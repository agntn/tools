import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import {
  createMcpHandler,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { expect, it } from "vite-plus/test";

import {
  createMcpServer,
  createMcpTrafficHistory,
  type McpTraffic,
  type McpTrafficOptions,
} from "../../src/mcp.ts";
import { echo, serverInfo } from "../fixtures/demo.ts";
import { sqlite } from "../fixtures/sqlite.ts";

async function stdio(traffic: McpTrafficOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer(serverInfo, [echo], { traffic });
  await server.connect(new StdioServerTransport(input, output));
  function post(message: Readonly<Record<string, unknown>>) {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
  post({
    id: 9,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: serverInfo },
  });
  await setImmediate();
  post({ method: "notifications/initialized" });
  return { server, post, output };
}

it("pairs opposite requests with the same wire ID and never waits for a notification reply", async () => {
  const events: McpTraffic[] = [];
  const { server, post } = await stdio({
    observe(event) {
      events.push(event);
    },
  });
  try {
    const ping = server.ping();
    await setImmediate();
    post({ method: "tools/list", id: 0 });
    post({ id: 0, result: {} });
    await ping;
    await setImmediate();
  } finally {
    await server.close();
  }
  expect(events).toMatchObject([
    { kind: "request", method: "initialize", request: 1 },
    { kind: "result", request: 1 },
    { kind: "notification", method: "notifications/initialized" },
    { kind: "request", direction: "out", method: "ping", request: 2 },
    { kind: "request", direction: "in", method: "tools/list", request: 3 },
    { kind: "result", direction: "in", method: "ping", request: 2 },
    { kind: "result", direction: "out", method: "tools/list", request: 3 },
    { kind: "close" },
  ]);
});

it("keeps an SSE error distinct from HTTP 200 on simultaneous connections", async () => {
  using connection = new DatabaseSync(":memory:");
  const database = sqlite(connection);
  const history = createMcpTrafficHistory(database, "left");
  const other = createMcpTrafficHistory(database, "right");
  async function exchange(method: string) {
    const server = createMcpServer(serverInfo, [], { extensions: [], traffic: history });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(
        new Request("https://example.org/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: "Bearer private",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "private-id",
            method,
            params: { secret: "private-key", url: "https://example.org/private" },
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      return await response.text();
    } finally {
      await server.close();
    }
  }
  const [failed, success] = await Promise.all([exchange("vendor/missing"), exchange("tools/list")]);
  expect(failed).toContain('"error"');
  expect(success).toContain('"result"');
  await history.flush();
  const first = await history.list({ limit: 1 });
  const events = [...first, ...(await history.list({ after: first[0]?.id }))];
  expect(events).toHaveLength(6);
  expect(JSON.stringify(events)).not.toContain("private");
  expect(await other.list()).toEqual([]);
  const ids = new Set(events.map((event) => event.connection));
  expect(ids.size).toBe(2);
  for (const id of ids) {
    const frames = events.filter((event) => event.connection === id);
    const request = frames[0];
    if (request?.kind !== "request") throw new Error("Missing request");
    expect(frames).toMatchObject([
      { kind: "request", direction: "in", request: 1 },
      {
        kind: request.method === "tools/list" ? "result" : "error",
        direction: "out",
        method: request.method,
        request: 1,
      },
      { kind: "close" },
    ]);
  }
});

it.for([false, true])(
  "only reports unfinished requests when cancelling SSE after a reply (batch: %s)",
  async (batch) => {
    const events: McpTraffic[] = [];
    const release = Promise.withResolvers<undefined>();
    const server = createMcpServer(serverInfo, [echo], {
      traffic: {
        observe(event) {
          events.push(event);
        },
      },
      refuse: () => release.promise,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const call = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: echo.name, arguments: { text: "hi" } },
    };
    try {
      const response = await transport.handleRequest(
        new Request("https://example.org/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify(batch ? [list, call] : list),
        }),
      );
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing SSE body");
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(echo.name);
      await reader.cancel();
      expect(events.filter((event) => event.kind === "disconnect")).toMatchObject(
        batch ? [{ method: "tools/call", request: 2 }] : [],
      );
    } finally {
      release.resolve(undefined);
      await setImmediate();
      await server.close();
    }
  },
);

it("observes discovery and Events on the HTTP transport created by the SDK", async () => {
  const events: McpTraffic[] = [];
  const handler = createMcpHandler(() =>
    createMcpServer(serverInfo, [echo], {
      extensions: [new EventsExtension()],
      traffic: {
        observe(event) {
          events.push(event);
        },
      },
    }),
  );
  const feed = new EventsClientExtension();
  const client = new Client(serverInfo, {
    extensions: [feed],
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (input, init) => await handler.fetch(new Request(input, init)),
      }),
    );
    await client.listTools();
    await feed.list();
  } finally {
    await client.close();
  }
  const methods = events.filter((event) => event.kind === "request").map((event) => event.method);
  expect(methods).toContain("server/discover");
  expect(methods).toContain("tools/list");
  expect(methods).toContainEqual(expect.stringContaining("events/list"));
});

it("reports a failed write on flush and keeps the following frames", async () => {
  using connection = new DatabaseSync(":memory:");
  const db = sqlite(connection);
  const history = createMcpTrafficHistory(db, "tenant");
  await history.list();
  connection.exec(
    "CREATE TRIGGER offline BEFORE INSERT ON agntn_tools_mcp_traffic BEGIN SELECT RAISE(FAIL, 'offline'); END",
  );
  const { server } = await stdio(history);
  await expect(history.flush()).rejects.toThrow("offline");
  connection.exec("DROP TRIGGER offline");
  await server.close();
  await history.flush();
  expect(await history.list()).toMatchObject([{ kind: "close" }]);
});

it("pairs a late ping reply with its cancellation", async () => {
  const events: McpTraffic[] = [];
  const { server, post } = await stdio({
    observe(event) {
      events.push(event);
    },
  });
  try {
    const controller = new AbortController();
    const ping = server.request({ method: "ping" }, { signal: controller.signal });
    await setImmediate();
    controller.abort();
    await expect(ping).rejects.toThrow();
    post({ id: 0, result: {} });
    await setImmediate();
    expect(events.slice(3)).toMatchObject([
      { kind: "request", request: 2, method: "ping", direction: "out" },
      { kind: "cancel", request: 2, direction: "out" },
      { kind: "result", request: 2, method: "ping", direction: "in" },
    ]);
  } finally {
    await server.close();
  }
});

it("distinguishes a dropped SSE response from the end of its HTTP transport", async () => {
  const events: McpTraffic[] = [];
  const release = Promise.withResolvers<undefined>();
  const server = createMcpServer(serverInfo, [echo], {
    traffic: {
      observe(event) {
        events.push(event);
      },
    },
    refuse: () => release.promise,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => "demo",
  });
  await server.connect(transport);
  function post(id: number, method: string) {
    return transport.handleRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(id === 0 ? {} : { "mcp-session-id": "demo", "mcp-protocol-version": "2025-11-25" }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params:
            method === "initialize"
              ? { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: serverInfo }
              : { name: echo.name, arguments: { text: "hi" } },
        }),
      }),
    );
  }
  try {
    expect(await (await post(0, "initialize")).text()).toContain("serverInfo");
    const first = await post(1, "tools/call");
    await first.body?.cancel();
    await setImmediate();
    release.resolve(undefined);
    await setImmediate();
    expect(await (await post(2, "tools/list")).text()).toContain(echo.name);
  } finally {
    await server.close();
  }
  expect(events).toMatchObject([
    { kind: "request", request: 1, method: "initialize" },
    { kind: "result", request: 1 },
    { kind: "request", request: 2 },
    { kind: "disconnect", request: 2, method: "tools/call" },
    { kind: "result", request: 2 },
    { kind: "request", request: 3 },
    { kind: "result", request: 3 },
    { kind: "close" },
  ]);
});

it("records cancellation and disconnect without inventing a reply", async () => {
  const events: McpTraffic[] = [];
  const { server, post } = await stdio({
    observe(event) {
      events.push(event);
    },
  });
  post({ id: "a", method: "tools/call", params: { name: echo.name, arguments: { text: "hi" } } });
  post({ method: "notifications/cancelled", params: { requestId: "a" } });
  post({ id: "b", method: "tools/list" });
  await server.close();
  await setImmediate();
  expect(events.slice(3)).toMatchObject([
    { kind: "request", request: 2 },
    { kind: "cancel", request: 2, method: "tools/call" },
    { kind: "request", request: 3 },
    { kind: "close" },
  ]);
});

it("keeps serving when both the observer and its error handler fail", async () => {
  const errors: unknown[] = [];
  const { server, post, output } = await stdio({
    observe(event) {
      if (event.kind === "request") throw new Error("offline");
      return Promise.reject(new Error("unavailable"));
    },
    onError(error) {
      errors.push(error);
      throw new Error("logger failed");
    },
  });
  const reply = Promise.withResolvers<string>();
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    if (chunk.includes('"id":12')) reply.resolve(chunk);
  });
  post({ id: 12, method: "tools/list" });
  expect(await reply.promise).toContain(echo.name);
  await server.close();
  expect(errors).toContainEqual(new Error("offline"));
  expect(errors).toContainEqual(new Error("unavailable"));
});
