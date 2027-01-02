import {
  ProtocolError,
  type ServerCapabilities,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import {
  EVENTS_LIST_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  type EventsExtension,
} from "@modelcontextprotocol/server/ext/events";

function supports(method: string) {
  return (
    method === EVENTS_LIST_METHOD ||
    method === EVENTS_SUBSCRIBE_METHOD ||
    method === EVENTS_UNSUBSCRIBE_METHOD
  );
}

/**
 * Only Events sees the modern revision. The host still negotiates its own wire format.
 *
 * @param extension - Webhook-only SDK registry.
 * @returns {ServerExtension} The three methods ChatGPT supports.
 */
export function openAiEvents(
  extension: Readonly<Pick<EventsExtension, "id" | "setup">>,
): ServerExtension {
  return {
    id: extension.id,
    setup(ctx) {
      const capabilities: ServerCapabilities & { events: Record<string, never> } = { events: {} };
      ctx.mcp.server.registerCapabilities(capabilities);

      const server = { getNegotiatedProtocolVersion: () => "2026-07-28" };
      // The SDK captures the server before installing handlers. Its later schema
      // registration needs the real McpServer as the HTTP header lookup key.
      const modern = new Proxy(ctx.mcp, {
        get(target, key): unknown {
          return key === "server" ? server : Reflect.get(target, key);
        },
      });
      let installing = false;
      extension.setup({
        ...ctx,
        get mcp() {
          return installing ? ctx.mcp : modern;
        },
        setRequestHandler(...args) {
          installing = true;
          if (supports(args[0])) ctx.setRequestHandler(...args);
        },
        use(method, middleware) {
          if (supports(method)) ctx.use(method, middleware);
        },
      });

      ctx.use(EVENTS_SUBSCRIBE_METHOD, async (...[request, context, next]) => {
        try {
          return await next(request, context);
        } catch (error) {
          if (error instanceof EventsError && error.kind === "callbackEndpointError") {
            throw new ProtocolError(-32_015, error.message, error.data);
          }
          throw error;
        }
      });
      ctx.use(EVENTS_UNSUBSCRIBE_METHOD, async (...[request, context, next]) => {
        try {
          return await next(request, context);
        } catch (error) {
          if (
            error instanceof EventsError &&
            error.kind === "notFound" &&
            typeof error.data === "object" &&
            error.data !== null &&
            "kind" in error.data &&
            error.data.kind === "subscription"
          ) {
            return {};
          }
          throw error;
        }
      });
    },
  };
}
