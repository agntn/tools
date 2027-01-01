---
name: tools-define
description: Define a tool with @agntn/tools and test it over MCP in memory. Use this to check what the client sees when an argument fails validation.
license: MIT
compatibility: Use a Node.js version supported by @agntn/tools (see engines.node). The example needs @modelcontextprotocol/server and @modelcontextprotocol/client from SDK v2.
---

# Test a tool over MCP

Calling `execute` directly skips the very check you want to test. Send the arguments through `client.callTool` instead. Both ends run in the same process. No port to pick, no host extension to install.

In a fresh project, run `pnpm add @agntn/tools @modelcontextprotocol/server@2 @modelcontextprotocol/client@2`. Save this as `check.mjs` and run `node check.mjs`.

```js
import assert from "node:assert/strict";
import { defineTool, Type } from "@agntn/tools";
import { createMcpServer } from "@agntn/tools/mcp";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

let calls = 0;
const legs = defineTool({
  name: "count_legs",
  title: "Count legs",
  description: "Count the legs on a group of spiders.",
  effect: "read",
  input: Type.Object({ spiders: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  execute({ spiders }) {
    calls++;
    const count = spiders * 8;
    return { content: [{ type: "text", text: String(count) }], details: { count } };
  },
});

const server = createMcpServer({ name: "bugs", version: "1" }, [legs]);
const client = new Client({ name: "check", version: "1" });
const [reader, writer] = InMemoryTransport.createLinkedPair();
const count = (spiders) => client.callTool({ name: legs.name, arguments: { spiders } });

try {
  await Promise.all([server.connect(writer), client.connect(reader)]);
  const valid = await count(2);
  assert.equal(valid.content[0].text, "16");
  console.log(valid.content[0].text);

  const invalid = await count(-1);
  assert.equal(invalid.isError, true);
  console.log(invalid.content[0].text);
  assert.equal(calls, 1);
} finally {
  await Promise.all([client.close(), server.close()]);
}
```

Two spiders, sixteen legs. Minus one spider? That's a bug.

```text
16
Invalid arguments at /spiders: must be >= 0
```

The second call resolves with `isError: true`. Read `content[0].text` for the field and the rule it broke. The counter stays at one because validation stopped the call before `execute`.

For your own tool, keep the input object closed with `additionalProperties: false`. Start with a call that works, then change just one argument. Check the error points to that field and the failed call didn't run your code.
