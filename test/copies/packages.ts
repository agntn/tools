import assert from "node:assert/strict";

import { Type, defineTool } from "@agntn/tools";
import { createEventExtensions, defineEvent } from "@agntn/tools/events";
import { createMcpServer } from "@agntn/tools/mcp";
import { composeMcpPackages } from "@agntn/tools/mcp-packages";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { createMcpHandler } from "@modelcontextprotocol/server";

const info = { name: "packed", version: "1" };
const payload = Type.Object({ title: Type.String() });
const blog = defineEvent({
  name: "blogs.post.published",
  description: "New posts.",
  history: "replayable",
  input: Type.Object({ url: Type.String() }),
  payload,
  check: (_, { cursor }) => ({
    events: [{ eventId: `blog:${cursor}`, data: { title: "A post" } }],
    cursor: `blog:${cursor}`,
  }),
});
const social = defineEvent({
  name: "socials.watch",
  description: "Posts or replies.",
  history: "replayable",
  input: Type.Object({ provider: Type.String(), target: Type.String(), filter: Type.String() }),
  payload,
  check({ filter }, { cursor }) {
    const id = `${filter}:${cursor}`;
    return { events: [{ eventId: id, data: { title: filter } }], cursor: id };
  },
});
function compose(scope: string) {
  return composeMcpPackages([
    { name: "blogs", events: [blog] },
    { name: "socials", events: [social] },
    {
      name: "memory",
      tools: () => [
        defineTool({
          name: "memory_get",
          title: "Read memory",
          description: "Read one entry.",
          effect: "read",
          input: Type.Object({ id: Type.String() }, { additionalProperties: false }),
          execute: ({ id }) => ({
            content: [{ type: "text", text: `${scope}:${id}` }],
            details: { id },
          }),
        }),
      ],
      prepareArguments: { memory_get: () => ({ id: "latest" }) },
    },
  ]);
}
const left = compose("left");
const right = compose("right");
assert.equal(left.toolOwners.get("memory_get"), "memory");
assert.deepEqual(
  [...left.eventOwners],
  [
    [blog.name, "blogs"],
    [social.name, "socials"],
  ],
);
const extensions = createEventExtensions(left.events, { checkIntervalMs: 60_000 });
for (const [catalog, scope] of [
  [left, "left"],
  [right, "right"],
] as const) {
  const handler = createMcpHandler(() =>
    createMcpServer(info, catalog.tools, {
      extensions,
      prepareArguments: catalog.prepareArguments,
    }),
  );
  const feed = new EventsClientExtension();
  const client = new Client(info, {
    extensions: [feed],
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (input, init) => await handler.fetch(new Request(input, init)),
      }),
    );
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["memory_get"],
    );
    assert.deepEqual(
      (await feed.list()).events.map((e) => e.name),
      [blog.name, social.name],
    );
    const result = await client.callTool({ name: "memory_get", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: `${scope}:latest` }]);
    const watch = (filter: string, cursor: string) =>
      feed.subscribe({
        name: social.name,
        arguments: { provider: "forum", target: "42", filter },
        cursor,
        delivery: "push",
      });
    const posts = await watch("posts", "0");
    const replies = await watch("replies", "0");
    assert.equal((await posts[Symbol.asyncIterator]().next()).value.eventId, "posts:0");
    await posts.cancel();
    assert.equal((await replies[Symbol.asyncIterator]().next()).value.eventId, "replies:0");
    await replies.cancel();
    const resumed = await watch("posts", "posts:0");
    assert.equal((await resumed[Symbol.asyncIterator]().next()).value.eventId, "posts:posts:0");
    await resumed.cancel();
    const articles = await feed.subscribe({
      name: blog.name,
      arguments: { url: "https://example.org" },
      cursor: "7",
      delivery: "push",
    });
    assert.equal((await articles[Symbol.asyncIterator]().next()).value.eventId, "blog:7");
    await articles.cancel();
  } finally {
    await client.close();
    await handler.close();
  }
}
