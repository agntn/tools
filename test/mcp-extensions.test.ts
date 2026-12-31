import {
  Client,
  InMemoryTransport,
  InsufficientScopeError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { createMcpHandler, McpServer, requireScopes, Server } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { z } from "zod";

import { Type } from "../src/index.ts";
import { createMcpServer, type McpExtensionOptions } from "../src/mcp.ts";
import { serveStdio } from "../src/stdio.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const skills = await SkillsExtension.load(
  memorySkillFiles({
    "echo/SKILL.md": "---\nname: echo\ndescription: Echo a word.\n---\nCall demo_echo.\n",
  }),
  { strict: true },
);
const events = new EventsExtension();
events.registerEvent("word.echoed", {
  emitOnly: true,
  payloadSchema: z.object({ word: z.string() }),
});
const both = { extensions: [skills, events] };
const tool = { ...echo, output: Type.Object({ word: Type.String(), times: Type.Integer() }) };

describe.each(["stdio", "Streamable HTTP"])("MCP extensions over %s", (transport) => {
  it.for([
    { version: "2025-11-25", options: {}, expected: [] },
    { version: "2025-11-25", options: both, expected: [skills.id] },
    { version: "2026-07-28", options: {}, expected: [] },
    { version: "2026-07-28", options: { extensions: [skills] }, expected: [skills.id] },
    { version: "2026-07-28", options: { extensions: [events] }, expected: [events.id] },
    { version: "2026-07-28", options: both, expected: [events.id, skills.id] },
  ] as const)(
    "$version advertises $expected",
    async ({ version, options, expected }, { onTestFinished }) => {
      const factory = () =>
        createMcpServer(serverInfo, [tool], {
          ...options,
          prepareArguments: { demo_echo: () => ({ word: "hi" }) },
        });
      expectTypeOf(factory).returns.toEqualTypeOf<Server | McpServer>();
      const feed = new EventsClientExtension();
      const client = new Client(
        { name: "test", version: "1" },
        {
          extensions: [feed],
          versionNegotiation: { mode: version === "2025-11-25" ? "legacy" : { pin: version } },
        },
      );
      onTestFinished(() => client.close());
      if (transport === "stdio") {
        const [reader, writer] = InMemoryTransport.createLinkedPair();
        const handle = serveStdio(factory, { transport: writer });
        onTestFinished(() => handle.close());
        await client.connect(reader);
      } else {
        const handler = createMcpHandler(factory);
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
            fetch: async (input, init) => await handler.fetch(new Request(input, init)),
          }),
        );
      }

      expect(client.getNegotiatedProtocolVersion()).toBe(version);
      const { tools, extensions } = client.getServerCapabilities() ?? {};
      expect(tools).toEqual({});
      expect(Object.keys(extensions ?? {}).sort()).toEqual(expected);
      const visible = new Set<string>(expected);
      const catalog = new SkillsClient(client);
      expect(catalog.supported).toBe(visible.has(skills.id));
      if (catalog.supported) {
        expect((await catalog.list()).skills).toMatchObject([{ uri: "skill://echo/SKILL.md" }]);
      }
      expect(feed.supported).toBe(visible.has(events.id));
      if (feed.supported) {
        expect((await feed.list()).events).toMatchObject([{ name: "word.echoed" }]);
      }

      expect((await client.listTools()).tools).toMatchObject([{ name: "demo_echo" }]);
      expect(await client.callTool({ name: "demo_echo", arguments: {} })).toMatchObject({
        content: [{ text: "hi" }],
        structuredContent: { word: "hi", times: 1 },
      });
      expect(await client.callTool({ name: "toString", arguments: {} })).toMatchObject({
        isError: true,
        content: [{ text: 'Unknown demo tool: "toString"' }],
      });
    },
  );
});

it("returns the low-level server unless the caller asks for the extension host", () => {
  const plain = createMcpServer(serverInfo, [echo], { refuse: () => undefined });
  const host = createMcpServer(serverInfo, [echo], { extensions: [] });
  const factory = (options?: McpExtensionOptions) => createMcpServer(serverInfo, [echo], options);

  expectTypeOf(plain).toEqualTypeOf<Server>();
  expect(plain).toBeInstanceOf(Server);
  expectTypeOf(host).toEqualTypeOf<McpServer>();
  expect(host).toBeInstanceOf(McpServer);
  expectTypeOf(factory).returns.toEqualTypeOf<Server | McpServer>();
  expect(factory()).toBeInstanceOf(Server);
  expect(factory(both)).toBeInstanceOf(McpServer);
});

it.for(["2025-11-25", "2026-07-28"] as const)(
  "checks extension resource scopes before reading over HTTP on %s",
  async (version, { onTestFinished }) => {
    const uri = "demo://sample";
    let reads = 0;
    const options = {
      extensions: [
        {
          id: "example.com/sample",
          setup({ mcp }) {
            const scopeChallenge = requireScopes("sample:read");
            mcp.registerResource("sample", uri, { scopeChallenge }, () => {
              reads++;
              return { contents: [{ uri, text: "sample" }] };
            });
          },
        },
      ],
    } satisfies McpExtensionOptions;
    const handler = createMcpHandler(() => createMcpServer(serverInfo, [echo], options));
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: version === "2025-11-25" ? "legacy" : { pin: version } } },
    );
    onTestFinished(() => client.close());
    const scopes: string[] = [];
    let status: number | undefined;
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        async fetch(input, init) {
          const response = await handler.fetch(new Request(input, init), {
            authInfo: { clientId: "test", token: "test", scopes },
          });
          status = response.status;
          return response;
        },
      }),
    );

    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    expect((await client.listTools()).tools).toMatchObject([{ name: "demo_echo" }]);
    await expect(client.readResource({ uri })).rejects.toBeInstanceOf(InsufficientScopeError);
    expect(status).toBe(403);
    expect(reads).toBe(0);

    scopes.push("sample:read");
    expect((await client.readResource({ uri })).contents).toEqual([{ uri, text: "sample" }]);
    expect(reads).toBe(1);
  },
);

it("rejects an extension that would lose its own tool handlers", () => {
  expect(() =>
    createMcpServer(serverInfo, [echo], {
      extensions: [
        {
          id: "example.com/other-tools",
          setup({ mcp }) {
            mcp.registerTool("other", {}, () => ({ content: [] }));
          },
        },
      ],
    }),
  ).toThrow(/tools\/list/);
});
