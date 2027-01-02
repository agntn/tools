import {
  type Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import {
  type EventsClientExtension,
  EventsError,
  type EventSubscription,
} from "@modelcontextprotocol/client/ext/events";

interface StreamOptions {
  readonly connect: (
    signal: AbortSignal,
  ) => Promise<{ client: Client; events: EventsClientExtension }>;
  readonly signal: AbortSignal;
  readonly name: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly cursor: string | null;
  readonly onGap: (cursor: string | null) => void;
  readonly onEvent: (
    event: { readonly id: string; readonly data: unknown },
    cursor: string | null,
  ) => void;
  readonly onReady: (cursor: string | null) => void;
}

export class EventsUnavailableError extends Error {
  override readonly name = "EventsUnavailableError";
}

function unavailable(error: unknown) {
  if (error instanceof EventsError)
    return error.kind === "notFound" || error.kind === "unsupported";
  if (error instanceof SdkError) return error.code === SdkErrorCode.CapabilityNotSupported;
  return error instanceof ProtocolError && error.code === ProtocolErrorCode.MethodNotFound;
}

async function consume(
  subscription: Pick<EventSubscription, "cursor" | typeof Symbol.asyncIterator>,
  options: StreamOptions,
) {
  options.onReady(subscription.cursor);
  const iterator = subscription[Symbol.asyncIterator]();
  let item = await iterator.next();
  while (!item.done && !options.signal.aborted) {
    const { eventId: id, data } = item.value;
    /** next() commits the previous event in the SDK, but only a complete page advances the cursor. */
    [item] = await Promise.all([
      iterator.next(),
      Promise.try(() => options.onEvent({ id, data }, subscription.cursor)),
    ]);
  }
}

async function listen(
  events: Readonly<Pick<EventsClientExtension, "subscribe">>,
  options: StreamOptions,
) {
  const { signal, name, cursor } = options;
  if (signal.aborted) return;
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();
  signal.addEventListener("abort", stop, { once: true });
  try {
    /** The SDK discovers the event type and falls back from push to poll. */
    const subscription = await Promise.race([
      events.subscribe({
        name,
        arguments: options.arguments,
        cursor,
        onGap(position) {
          if (!signal.aborted) options.onGap(position);
        },
      }),
      stopped.promise,
    ]);
    if (!subscription) return;
    try {
      if (!signal.aborted) await Promise.race([consume(subscription, options), stopped.promise]);
    } finally {
      await subscription.cancel();
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Read one connection until cancellation or disconnect. The caller owns reconnects.
 *
 * @param options - A fresh connected client, subscription and delivery callbacks.
 * @returns {Promise<void>} Settles after the dedicated client closes.
 */
export async function readEventStream(options: StreamOptions): Promise<void> {
  if (options.signal.aborted) return;
  try {
    const connection = await options.connect(options.signal);
    try {
      await listen(connection.events, options);
    } finally {
      await connection.client.close();
    }
  } catch (error) {
    if (options.signal.aborted) return;
    if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed) return;
    if (unavailable(error))
      throw new EventsUnavailableError("Event type unavailable on this server");
    throw error;
  }
}
