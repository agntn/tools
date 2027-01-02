import type { McpHost } from "./mcp-answers.ts";

const products = ["opencode", "codex", "chatgpt", "dots", "grok", "cursor"] as const;
type Product = (typeof products)[number];

/** A client claim and where it came from. Never use a hint to authorize a call. */
export interface McpHint<T extends string = string> {
  readonly value: T;
  readonly source: string;
}

/** Only the host can supply a verified OAuth client ID. */
export interface McpClientContext {
  readonly verifiedClientId?: string;
  readonly client: Product | "unknown" | "ambiguous";
  readonly hints: readonly McpHint<Product>[];
  readonly conversationId?: McpHint;
  readonly sessionId?: McpHint;
  readonly callId?: McpHint;
  readonly traceId?: McpHint;
}

function hint(source: string, raw: unknown): McpHint | undefined {
  if (typeof raw !== "string") return;
  const value = raw.trim();
  if (value.length > 512) return;
  return /^[!-~]+$/.test(value) && !value.includes(",") ? { source, value } : undefined;
}

function trace(raw: unknown): McpHint | undefined {
  if (typeof raw !== "string") return;
  if (!/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-[a-f0-9]{2}$/.test(raw)) return;
  return { source: "traceparent", value: raw.slice(3, 35) };
}

function namedClient(source: string, raw: unknown): McpHint<Product> | undefined {
  if (typeof raw !== "string") return;
  const name = raw.split(/[ /]/, 1)[0]?.toLowerCase();
  const value = products.find((product) => product === name);
  return value ? { source, value } : undefined;
}

function clientInfo(name: unknown, request: unknown): McpHint<Product> | undefined {
  const source = "io.modelcontextprotocol/clientInfo.name";
  if (typeof request === "string") {
    const pair = `${source} + openai/request_id`;
    if (name === "openai-mcp" && /^(?:wfr|acr)_[0-9a-f]{32}$/.test(request)) {
      return { source: pair, value: "dots" };
    }
    if (
      name === "openai-mcp (Codex)" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request)
    ) {
      return { source: pair, value: "chatgpt" };
    }
  }
  return namedClient(source, name);
}

function field(record: unknown, key: string): unknown {
  if (record && typeof record === "object" && Object.hasOwn(record, key)) {
    return (record as Readonly<Record<string, unknown>>)[key];
  }
  return undefined;
}

function identify(hints: readonly McpHint<Product>[]): McpClientContext["client"] {
  const first = hints[0]?.value;
  return hints.some(({ value }) => value !== first) ? "ambiguous" : (first ?? "unknown");
}

type Metadata = NonNullable<McpHost["meta"]>;

function conversation(meta: Metadata, headers?: Headers): McpHint | undefined {
  return (
    hint("x-openai-session", headers?.get("x-openai-session")) ??
    hint("openai/session", meta["openai/session"]) ??
    hint("gen_ai.conversation.id", meta["gen_ai.conversation.id"])
  );
}

function session(headers?: Headers): McpHint | undefined {
  return (
    hint("mcp-session-id", headers?.get("mcp-session-id")) ??
    hint("x-session-id", headers?.get("x-session-id"))
  );
}

function signals(meta: Metadata, host: Pick<McpHost, "clientName" | "request">) {
  const openCode = hint("ai.opencode/sessionID", meta["ai.opencode/sessionID"]);
  const codex = hint(
    "x-codex-turn-metadata.thread_id",
    field(meta["x-codex-turn-metadata"], "thread_id"),
  );
  const requestId = hint("openai/request_id", meta["openai/request_id"]);
  const info = host.clientName ?? field(meta["io.modelcontextprotocol/clientInfo"], "name");
  const hints: McpHint<Product>[] = [];
  if (openCode) hints.push({ value: "opencode", source: openCode.source });
  if (codex) hints.push({ value: "codex", source: codex.source });
  const client = clientInfo(info, requestId?.value);
  if (client) hints.push(client);
  const agent = namedClient("user-agent", host.request?.headers.get("user-agent"));
  if (agent) hints.push(agent);
  return { hints, openCode, codex, requestId };
}

/**
 * Read one call without retaining its request. A transport session can carry many conversations.
 *
 * @param host - The MCP host, absent on a bare stdio call.
 * @param verifiedClientId - OAuth client ID already verified by the host, never read from the wire.
 * @returns {McpClientContext} Product hints and the first valid ID of each kind with its source.
 */
export function resolveMcpContext(host?: McpHost, verifiedClientId?: string): McpClientContext {
  const input: Partial<McpHost> = host ?? {};
  const headers = input.request?.headers;
  const meta = input.meta ?? {};
  const { hints, openCode, codex, requestId } = signals(meta, input);
  return {
    verifiedClientId,
    client: identify(hints),
    hints,
    conversationId: openCode ?? codex ?? conversation(meta, headers),
    sessionId: session(headers),
    callId: hint("gen_ai.tool.call.id", meta["gen_ai.tool.call.id"]) ?? requestId,
    traceId: trace(headers?.get("traceparent")),
  };
}
