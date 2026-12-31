import { fileURLToPath } from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vite-plus/test";

import { createMcpServer } from "../src/mcp.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";
import { commentExtensions } from "./fixtures/events-cli.ts";

const fixture = fileURLToPath(new URL("fixtures/events-cli.ts", import.meta.url));
const first = { eventId: "42:11", data: { body: "First" } };
const second = { eventId: "42:12", data: { body: "Second" } };

describe.each(["stdio", "Streamable HTTP"])("MCP Events over %s", (transport) => {
  it.for(["poll", "push"] as const)(
    "%s delivers pages, resumes after cancellation and reports missing history",
    async (delivery, { onTestFinished }) => {
      const feed = new EventsClientExtension({ pollIntervalFloorMs: 5 });
      const client = new Client(
        { name: "test", version: "1" },
        { extensions: [feed], versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      onTestFinished(() => client.close());
      if (transport === "stdio") {
        await client.connect(
          new StdioClientTransport({ command: process.execPath, args: [fixture, "mcp"] }),
        );
      } else {
        const extensions = commentExtensions();
        const handler = createMcpHandler(() => createMcpServer(serverInfo, [echo], { extensions }));
        onTestFinished(() => handler.close());
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
            fetch: async (input, init) => await handler.fetch(new Request(input, init)),
          }),
        );
      }

      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect((await feed.list()).events).toMatchObject([
        {
          name: "issue.comment",
          delivery: ["poll", "push"],
          inputSchema: {
            type: "object",
            properties: { issue: { type: "integer", minimum: 1 } },
            required: ["issue"],
          },
          payloadSchema: {
            type: "object",
            properties: { body: { type: "string" } },
            required: ["body"],
          },
        },
      ]);

      const gaps: (string | null)[] = [];
      const failure = Promise.withResolvers<never>();
      client.onerror = failure.reject;
      async function subscribe(cursor: string | null) {
        const request = feed.subscribe({
          name: "issue.comment",
          arguments: { issue: 42 },
          delivery,
          cursor,
          onGap: (position) => gaps.push(position),
        });
        const subscription = await Promise.race([request, failure.promise]);
        onTestFinished(() => subscription.cancel());
        expect(subscription.deliveryMode).toBe(delivery);
        const iterator = subscription[Symbol.asyncIterator]();
        return {
          subscription,
          next: () => Promise.race([iterator.next(), failure.promise]),
        };
      }

      const live = await subscribe(null);
      expect(await live.next()).toMatchObject({ value: first });
      expect(await live.next()).toMatchObject({ value: second });
      const saved = live.subscription.cursor;
      expect(saved).toBe("11");
      await live.subscription.cancel();
      expect((await live.next()).done).toBe(true);

      const resumed = await subscribe(saved);
      expect(await resumed.next()).toMatchObject({ value: second });
      await resumed.subscription.cancel();
      expect(gaps).toEqual([]);

      const expired = await subscribe("1");
      expect(await expired.next()).toMatchObject({ value: first });
      expect(gaps).toEqual(["10"]);
      const result = await client.callTool({ name: "demo_echo", arguments: { word: "hi" } });
      expect(result.content).toMatchObject([{ text: "hi" }]);
    },
  );
});
