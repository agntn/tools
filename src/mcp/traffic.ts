import type { Transport } from "@modelcontextprotocol/server";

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

function exchanges() {
  const pending = { in: new Map<Id, Exchange>(), out: new Map<Id, Exchange>() };
  let sequence = 0;
  function take(direction: Direction, id: unknown) {
    if (typeof id !== "number" && typeof id !== "string") return undefined;
    const pair = pending[direction].get(id);
    pending[direction].delete(id);
    return pair;
  }
  return (direction: Direction, message: Message): Frame => {
    if (message.method === undefined) {
      const pair = take(direction === "in" ? "out" : "in", message.id);
      return message.error
        ? { kind: "error", code: message.error.code, ...pair }
        : { kind: "result", ...pair };
    }
    const method = methodName(message.method);
    if (message.id !== undefined && message.id !== null) {
      const pair = { request: ++sequence, method };
      pending[direction].set(message.id, pair);
      return { kind: "request", ...pair };
    }
    if (method === "notifications/cancelled") {
      return { kind: "cancel", ...take(direction, message.params?.requestId) };
    }
    return { kind: "notification", method };
  };
}

function observeConnection(options: McpTrafficOptions) {
  const connection = crypto.randomUUID();
  const frame = exchanges();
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
      if (!closed)
        void emit({ connection, time: Date.now(), direction, ...frame(direction, message) }).catch(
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
    const send = transport.send.bind(transport);
    const { onmessage, onclose } = transport;
    transport.onmessage = (message, extra) => {
      observer.message("in", message);
      onmessage?.call(transport, message, extra);
    };
    transport.send = (message, settings) => {
      observer.message("out", message);
      return send(message, settings);
    };
    transport.onclose = () => {
      observer.close();
      transport.send = send;
      onclose?.call(transport);
    };
    try {
      await connect(transport);
    } catch (error) {
      transport.send = send;
      transport.onmessage = onmessage;
      transport.onclose = onclose;
      throw error;
    }
  };
}
