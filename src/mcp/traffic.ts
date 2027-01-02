import {
  WebStandardStreamableHTTPServerTransport,
  type Transport,
} from "@modelcontextprotocol/server";

type Direction = "in" | "out";
type Id = string | number;

interface Message {
  readonly id?: Id | null;
  readonly method?: string;
  readonly error?: { readonly code: number };
  readonly params?: Readonly<Record<string, unknown>>;
}
interface Exchange {
  readonly request: number;
  readonly method: string;
}

type Frame =
  | ({ readonly kind: "request" } & Exchange)
  | { readonly kind: "notification"; readonly method: string }
  | ({ readonly kind: "cancel" } & Partial<Exchange>)
  | ({ readonly kind: "result" } & Partial<Exchange>)
  | ({ readonly kind: "error"; readonly code: number } & Partial<Exchange>);

/** A result is a protocol reply, not proof that a tool succeeded or the peer received it. */
export type McpTraffic = { readonly connection: string; readonly time: number } & (
  | { readonly kind: "close" }
  | ({ readonly kind: "disconnect" } & Exchange)
  | (Frame & { readonly direction: Direction })
);

export interface McpTrafficOptions {
  readonly observe: (event: McpTraffic) => void | PromiseLike<void>;
  readonly onError?: (error: unknown) => void | PromiseLike<void>;
}

/* Method names are the only client text in the log. Leave URLs and oversized names out. */
function methodName(value: string) {
  return /^[\w.-][\w./-]{0,255}$/u.test(value) ? value : "[redacted]";
}

function exchanges(markAnswered: (pair: Exchange) => void) {
  const pending = { in: new Map<Id, Exchange>(), out: new Map<Id, Exchange>() };
  const cancelled = { in: new Map<Id, Exchange>(), out: new Map<Id, Exchange>() };
  let sequence = 0;
  function take(direction: Direction, id: unknown) {
    if (typeof id !== "number" && typeof id !== "string") return undefined;
    const pair = pending[direction].get(id) ?? cancelled[direction].get(id);
    pending[direction].delete(id);
    cancelled[direction].delete(id);
    return pair;
  }
  /* A reply can cross a cancellation on the wire. Most cancelled requests never get one. */
  function cancel(direction: Direction, id: unknown) {
    if (typeof id !== "number" && typeof id !== "string") return undefined;
    const pair = take(direction, id);
    if (pair) {
      const recent = cancelled[direction];
      recent.set(id, pair);
      if (recent.size > 64) {
        const first = recent.keys().next();
        if (!first.done) recent.delete(first.value);
      }
    }
    return pair;
  }
  return (direction: Direction, message: Message): Frame => {
    if (message.method === undefined) {
      const pair = take(direction === "in" ? "out" : "in", message.id);
      if (pair) markAnswered(pair);
      return message.error
        ? { ...pair, kind: "error", code: message.error.code }
        : { ...pair, kind: "result" };
    }
    const method = methodName(message.method);
    if (message.id !== undefined && message.id !== null) {
      const pair = { kind: "request" as const, request: ++sequence, method };
      cancelled[direction].delete(message.id);
      pending[direction].set(message.id, pair);
      return pair;
    }
    if (method === "notifications/cancelled") {
      return { ...cancel(direction, message.params?.requestId), kind: "cancel" };
    }
    return { kind: "notification", method };
  };
}

function observeConnection(options: McpTrafficOptions) {
  const connection = crypto.randomUUID();
  const answered = new WeakSet<Exchange>();
  const frame = exchanges((pair) => answered.add(pair));
  let closed = false;
  async function emit(event: McpTraffic) {
    try {
      await options.observe(event);
    } catch (error) {
      await options.onError?.(error);
    }
  }
  return {
    message(direction: Direction, message: Message) {
      if (closed) return undefined;
      const event = frame(direction, message);
      void emit({ connection, time: Date.now(), direction, ...event }).catch(() => undefined);
      return event;
    },
    disconnect(pair: Exchange) {
      const { request, method } = pair;
      if (!closed && !answered.has(pair))
        void emit({ connection, time: Date.now(), kind: "disconnect", request, method }).catch(
          () => undefined,
        );
    },
    close() {
      if (!closed)
        void emit({ connection, time: Date.now(), kind: "close" }).catch(() => undefined);
      closed = true;
    },
  };
}

/**
 * Keep the actual transport: the SDK looks up its negotiated revision by object identity.
 *
 * @param connect - Bound SDK entry point.
 * @param options - Host observer and error reporter.
 * @returns {Function} A connection handler with its own request IDs per transport.
 */
export function watchTransport(
  connect: (transport: Transport) => Promise<void>,
  options: McpTrafficOptions,
): (transport: Transport) => Promise<void> {
  return async (transport) => {
    const observer = observeConnection(options);
    const streams = new WeakMap<Request, Exchange[]>();
    let restoreHttp: (() => void) | undefined;
    if (transport instanceof WebStandardStreamableHTTPServerTransport) {
      const handle = transport.handleRequest.bind(transport);
      restoreHttp = () => {
        transport.handleRequest = handle;
      };
      transport.handleRequest = async (request, settings) => {
        const response = await handle(request, settings);
        const requests = streams.get(request);
        if (
          !requests ||
          !response.body ||
          !response.headers.get("content-type")?.startsWith("text/event-stream")
        )
          return response;
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              const chunk = await reader.read();
              if (chunk.done) controller.close();
              else controller.enqueue(chunk.value);
            },
            cancel(reason: unknown) {
              for (const pair of requests) observer.disconnect(pair);
              return reader.cancel(reason);
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, response);
      };
    }
    const send = transport.send.bind(transport);
    const { onmessage, onclose } = transport;
    transport.onmessage = (message, extra) => {
      const event = observer.message("in", message);
      if (restoreHttp && extra?.request && event?.kind === "request") {
        const pairs = streams.get(extra.request);
        if (pairs) pairs.push(event);
        else streams.set(extra.request, [event]);
      }
      onmessage?.call(transport, message, extra);
    };
    transport.send = (message, settings) => {
      observer.message("out", message);
      return send(message, settings);
    };
    transport.onclose = () => {
      observer.close();
      restoreHttp?.();
      transport.send = send;
      onclose?.call(transport);
    };
    try {
      await connect(transport);
    } catch (error) {
      restoreHttp?.();
      transport.send = send;
      transport.onmessage = onmessage;
      transport.onclose = onclose;
      throw error;
    }
  };
}
