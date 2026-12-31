import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler } from "@modelcontextprotocol/server";

/* Static imports would load the adapters before the root import can be checked in isolation. */
const hooks = registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:node:)?fs(?:\/|$)/);
    return next(specifier, context);
  },
});
const { defineTool, Type } = await import("@agntn/tools");
hooks.deregister();

const { createMcpServer } = await import("@agntn/tools/mcp");
const { loadPackageSkills } = await import("@agntn/tools/skills");
const { serveStdio } = await import("@agntn/tools/stdio");
const info = { name: "packed", version: "1" };
const echo = defineTool({
  name: "demo_echo",
  title: "Echo",
  description: "Echo a word.",
  effect: "read",
  input: Type.Object({ word: Type.String() }, { additionalProperties: false }),
  execute: ({ word }) => ({ content: [{ type: "text", text: word }], details: { word } }),
});
const extensions = await loadPackageSkills(import.meta.dirname, { pageSize: 1 });
const factory = () => createMcpServer(info, [echo], { extensions });

if (process.argv[2] === "stdio") {
  serveStdio(factory);
} else {
  const handler = createMcpHandler(factory);
  const stdio = new StdioClientTransport({
    command: process.execPath,
    args: [import.meta.filename, "stdio"],
  });
  const http = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: async (input, init) => await handler.fetch(new Request(input, init)),
  });
  for (const transport of [stdio, http]) {
    const client = new Client(info);
    try {
      await client.connect(transport);
      const catalog = new SkillsClient(client);
      const { skills } = await catalog.list();
      const uri = "skill://echo/SKILL.md";
      const uris = skills.map((item) => item.uri);
      assert.deepEqual(uris, ["skill://again/SKILL.md", uri]);
      const { skill } = await catalog.get(uri);
      for (const file of ["SKILL.md", "references/word.md"]) {
        const result = await catalog.read(skill, file);
        assert.equal(result.verified, true);
        assert.equal(result.text, await readFile(join("skills/echo", file), "utf8"));
      }
      const result = await client.callTool({ name: "demo_echo", arguments: { word: "hi" } });
      assert.deepEqual(result.content, [{ type: "text", text: "hi" }]);
    } finally {
      await client.close();
    }
  }
  await handler.close();
}
