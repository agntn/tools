import { describe, expect, it } from "vite-plus/test";

import { resolveMcpContext } from "../src/mcp.ts";

function http(headers: Readonly<Record<string, string>>, meta?: Readonly<Record<string, unknown>>) {
  return { mcp: true, request: new Request("https://example.org", { headers }), meta } as const;
}

describe("resolveMcpContext", () => {
  it("keeps a bare stdio call anonymous", () => {
    expect(resolveMcpContext()).toStrictEqual({
      client: "unknown",
      hints: [],
      verifiedClientId: undefined,
      conversationId: undefined,
      sessionId: undefined,
      callId: undefined,
      traceId: undefined,
    });
  });

  it("counts the ID without its padding", () => {
    const value = "a".repeat(512);
    const meta = { "openai/session": ` ${value} ` };
    expect(resolveMcpContext({ mcp: true, meta }).conversationId?.value).toBe(value);
  });

  it("reads nested Codex metadata over stdio", () => {
    const meta = {
      "x-codex-turn-metadata": { thread_id: " thread-7 " },
      "openai/session": "other",
    };
    expect(resolveMcpContext({ mcp: true, meta })).toMatchObject({
      client: "codex",
      conversationId: { source: "x-codex-turn-metadata.thread_id", value: "thread-7" },
    });
  });

  it("retains conflicting evidence without overwriting the verified client", () => {
    const host = http(
      { "user-agent": "Cursor/1.0", authorization: "private", "x-session-id": "transport" },
      {
        "ai.opencode/sessionID": "chat",
        "x-codex-turn-metadata": { thread_id: "other" },
        verifiedClientId: "private",
      },
    );
    const context = resolveMcpContext(host, "registered");
    expect(context).toMatchObject({
      verifiedClientId: "registered",
      client: "ambiguous",
      hints: [
        { value: "opencode", source: "ai.opencode/sessionID" },
        { value: "codex", source: "x-codex-turn-metadata.thread_id" },
        { value: "cursor", source: "user-agent" },
      ],
      conversationId: { value: "chat", source: "ai.opencode/sessionID" },
      sessionId: { value: "transport", source: "x-session-id" },
    });
    expect(JSON.stringify(context)).not.toContain("private");
    expect(resolveMcpContext(host).verifiedClientId).toBeUndefined();
  });

  it.each([
    ["openai-mcp", `wfr_${"a".repeat(32)}`, "dots"],
    ["openai-mcp", `acr_${"b".repeat(32)}`, "dots"],
    ["openai-mcp (Codex)", "12345678-1234-1234-1234-123456789abc", "chatgpt"],
    ["openai-mcp (Codex)", "acr_short", "unknown"],
    ["openai-mcp", "plain", "unknown"],
  ])("reads %s with request %s as %s", (name, id, client) => {
    const host = http(
      { "user-agent": "openai-mcp/1.0" },
      {
        "io.modelcontextprotocol/clientInfo": { name },
        "openai/request_id": id,
      },
    );
    expect(resolveMcpContext(host)).toMatchObject({
      client,
      callId: { source: "openai/request_id", value: id },
    });
  });

  it("keeps transport, conversation, tool call and trace separate", () => {
    const trace = "a".repeat(32);
    const host = http(
      {
        "user-agent": "Grok/1",
        "x-openai-session": "conversation",
        "mcp-session-id": "transport",
        "x-session-id": "other",
        traceparent: `00-${trace}-0123456789abcdef-01`,
      },
      {
        "gen_ai.tool.call.id": "call",
        "openai/request_id": "request",
        "openai/session": "other",
      },
    );
    expect(resolveMcpContext(host)).toMatchObject({
      client: "grok",
      conversationId: { source: "x-openai-session", value: "conversation" },
      sessionId: { source: "mcp-session-id", value: "transport" },
      callId: { source: "gen_ai.tool.call.id", value: "call" },
      traceId: { source: "traceparent", value: trace },
    });
  });

  it("ignores malformed IDs and never turns a shared agent into a product", () => {
    const host = http(
      {
        "user-agent": "openai-mcp/1",
        "mcp-session-id": "transport",
        traceparent: `00-${"0".repeat(32)}-0123456789abcdef-01`,
      },
      {
        "ai.opencode/sessionID": " ",
        "x-codex-turn-metadata": { thread_id: {} },
        "openai/session": "x".repeat(513),
        "gen_ai.tool.call.id": "a\nb",
        "openai/request_id": "a,b",
      },
    );
    expect(resolveMcpContext(host)).toMatchObject({
      client: "unknown",
      conversationId: undefined,
      callId: undefined,
      traceId: undefined,
    });
    expect(
      resolveMcpContext({ ...host, meta: { ...host.meta, "gen_ai.conversation.id": "valid" } })
        .conversationId,
    ).toEqual({ source: "gen_ai.conversation.id", value: "valid" });
  });
});
