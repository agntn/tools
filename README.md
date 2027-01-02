# @agntn/tools

[![npm version](https://npmx.dev/api/registry/badge/version/@agntn/tools)](https://npmx.dev/package/@agntn/tools)
[![npm downloads](https://npmx.dev/api/registry/badge/downloads/@agntn/tools)](https://npmx.dev/package/@agntn/tools)
[![license](https://npmx.dev/api/registry/badge/license/@agntn/tools)](https://npmx.dev/package/@agntn/tools)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/agntn/tools)

🧰 Five hosts, one definition. You write the tool once. MCP, Pi, OMP, OpenCode and the AI SDK each get it the way they like it.

Want to watch it happen? [tools.agntn.dev](https://tools.agntn.dev) has the docs and a playground. One call, MCP, Pi, OMP, OpenCode and the AI SDK, all live in your tab.

## Why?

MCP wants an `inputSchema`. Pi wants `parameters` and a prompt snippet. OMP swaps your TypeBox for its own. The AI SDK wants yet another schema. So every tool lived in a file per host, and those files drift. Now it lives in one.

## ✨ Features

- 📝 **One definition.** Name, schema, effect and `execute`. That's the whole tool.
- 🔌 **Five host adapters.** `createMcpServer`, `registerPiTools`, `registerOmpTools`, `registerOpencodeTools` and `toAiTool`. One call each.
- 🛡️ **Validation on every host.** The core checks each call before your code runs. Even when the host skips its own check.
- 🗣️ **Errors a model can use.** A misspelled key names itself and the keys you do take. An enum lists its values.
- 🧵 **One line per error.** Newlines, escape codes and bidi tricks in echoed text get flattened. No forged lines.
- 🪤 **The OMP TypeBox trap, defused.** TypeBox is bundled, so OMP has nothing left to rewrite behind your back.
- 🧪 **Schema rules at definition time.** An open object or a union of literals fails in `defineTool`. Not three weeks later in a model's hands.
- ⏳ **Progress that gets somewhere.** `progress?.("still at it")` turns into `onUpdate` in Pi and OMP, `notifications/progress` in MCP and one live line in your terminal. A slow call stops looking like a dead one.
- 🙋 **Ask the person, not the model.** `ask?.({ message, schema })` becomes MCP elicitation, or one dialog per field in Pi and OMP. Three puzzles match? Let them pick instead of letting the model guess.
- 🔎 **Tools when you need them.** `AGNTN_PI_EXPOSURE=deferred` keeps Pi tools out of the prompt. The ones nobody called today stop riding along. Turn on `tool_search` and the model still finds them.
- ⌨️ **A CLI on the side.** `runCli` turns the same tools into commands, no CLI library needed. Flags come from the schema. Hints add positionals, short flags and stdin.
- 🌐 **Runs anywhere.** No `node:*` import in the core or the host adapters. The docs site runs them in a browser tab. The CLI is the one Node part, as a CLI should be.

## 📦 Install

```bash
pnpm add @agntn/tools
```

Node.js 26 or newer. Then add the hosts you serve. Each one is an optional peer.

## 🚀 First call

```ts
import { defineTool, Type } from "@agntn/tools";
import { createMcpServer } from "@agntn/tools/mcp";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

const slugTool = defineTool({
  name: "text_slug",
  title: "Text Slug",
  description: "Turn a title into a lowercase URL slug.",
  effect: "read",
  input: Type.Object({ text: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  execute: ({ text }) => {
    const slug =
      text
        .toLowerCase()
        .match(/[a-z0-9]+/g)
        ?.join("-") ?? "";
    return { content: [{ type: "text", text: slug }], details: { slug } };
  },
});

const server = createMcpServer({ name: "slugs", version: "1.0.0" }, [slugTool]);
const client = new Client({ name: "demo", version: "1.0.0" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

console.log(await client.callTool({ name: "text_slug", arguments: { text: "Hello, World" } }));
console.log(await client.callTool({ name: "text_slug", arguments: { txt: "Hello, World" } }));
```

```text
{ content: [ { type: 'text', text: 'hello-world' } ] }
{
  content: [
    {
      type: 'text',
      text: 'Invalid arguments: unknown property "txt"; takes text\n' +
        'Invalid arguments at /: must have required properties text'
    }
  ],
  isError: true
}
```

The typo never reached `execute`. The model gets told what it did wrong and what the tool takes. Pi, OMP and the AI SDK hand it the same two lines, only through their own error channel. [Validation and errors](https://tools.agntn.dev/guide/validation) has the table.

HTTP 200 is a poor witness. The next SSE frame can still be a JSON-RPC error. Pass `traffic: { observe: console.log }` in the third argument to `createMcpServer` to see requests, replies, notifications, cancellations and disconnects on HTTP or stdio. Leave it out to record nothing.

The observer sees what reaches the server. The SDK handles `subscriptions/listen` itself in `createMcpHandler` and `serveStdio`, outside that view. On `WebStandardStreamableHTTPServerTransport`, cancelling an SSE response reports `disconnect` for its requests. The transport can still serve another request.

For history, import `createMcpTrafficHistory` from `@agntn/tools/mcp`. Give `const history = createMcpTrafficHistory(database, scope)` a D1 client from `@agntn/databases` and a scope from your authentication layer. Pass `{ traffic: history }` and call `await history.flush()` before reading `await history.list()`.

On Workers, create a history per HTTP request. Share the database, not the write queue. A stalled write would otherwise hold up the next request's `flush()`.

On shutdown, stop accepting work and `await server.close()` first. That writes one last frame. Then `await history.flush()` before closing storage or exiting.

Each connection gets a fresh ID. Request numbers are local aliases, so a client can't slip a private URL into the log as a string ID. No headers, arguments, results or error messages go into history.

## 🤖 Hosts

| Host     | Adapter                                              | Peer                              |
| -------- | ---------------------------------------------------- | --------------------------------- |
| MCP      | `createMcpServer` from `@agntn/tools/mcp`            | `@modelcontextprotocol/server`    |
| H3       | `toH3Tools` from `@agntn/tools/h3`                   | `h3-mcp`                          |
| Docus    | `toToolkitTools` from `@agntn/tools/toolkit`         | `zod`, `@nuxtjs/mcp-toolkit@0.x`  |
| Nitro    | `toNitroTools` from `@agntn/tools/nitro`             | `nitro-mcp-toolkit` (Toolkit 1.x) |
| Pi       | `registerPiTools` from `@agntn/tools/pi`             | `@earendil-works/pi-coding-agent` |
| OMP      | `registerOmpTools` from `@agntn/tools/omp`           | `@oh-my-pi/pi-coding-agent`       |
| OpenCode | `registerOpencodeTools` from `@agntn/tools/opencode` | `@opencode/plugin`, types only    |
| AI SDK   | `toAiTool` from `@agntn/tools/ai`                    | `ai`                              |
| CLI      | `runCli` from `@agntn/tools/cli`                     | none                              |
| HTTP     | `createHttpHandler` from `@agntn/tools/http`         | none                              |

Install only what you ship. An MCP server doesn't need the AI SDK, and nobody makes it pretend. Every host has its own page with the gotchas: [tools.agntn.dev/hosts](https://tools.agntn.dev/hosts).

### Remote skills in Pi and OMP

Already connected to an MCP server? No need to install the package just for its `SKILL.md`. Register the commands once in your extension:

```ts
import { registerMcpSkills } from "@agntn/tools/skills-client";

registerMcpSkills(pi, { slugs: client });
```

Remote skills need `@modelcontextprotocol/client` 2.4 or newer in the 2.x series. If the project already uses that client, npm checks the version even without the commands.

Pick a skill with `/mcp-skill` or go straight to `/mcp-skill slugs skill://slugs/SKILL.md`. Two servers, two `slugs`? The picker puts the server name first. Installed skills take precedence.

Approve the instructions for your next turn. For a supporting file, use `/mcp-skill-file references/examples.md` on the last skill you approved. Neither command installs a skill or runs a script.

### Run webhooks on a schedule

A Worker can go to sleep before the first retry. Use `createWebhookJobs` from `@agntn/tools/webhook-jobs` with a D1 client from `@agntn/databases/d1/binding` and a shared AES-GCM `CryptoKey`. Keep the key outside the database.

Create `jobs` with `createWebhookJobs({ events, getPrincipal, webhook, database, key, intervalMs })` and pass `jobs.extensions` to the server. Cron can beat the first subscriber to the queue. Whoever gets there first sets up storage. Call `await jobs.migrate()` only if you want to do it ahead of time.

Call `await jobs.processDue({ limit: 10, signal })` from Cron for up to ten subscriptions, one page each. A retry keeps the original body and webhook ID. The receiver can spot a repeat even if the previous Worker died after the POST.

Install `@agntn/databases` only for this adapter. Plain Events still work without it.

### Follow MCP events in Pi and OMP

A new comment on #42 deserves a ping. A whole model turn? Probably not.

```ts
import { registerPiEvents } from "@agntn/tools/events-client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const comments = registerPiEvents(pi, {
  namespace: "forum",
  transport: () => new StdioClientTransport({ command: "forum", args: ["mcp"] }),
  resolve: (id) => ({ name: "issue.comment", arguments: { issue: Number(id) } }),
});

pi.registerCommand("follow", { handler: async (id) => comments.subscribe(id) });
pi.registerCommand("unfollow", { handler: async (id) => comments.unsubscribe(id) });
```

Use `registerOmpEvents` in OMP. Both need `@modelcontextprotocol/client` 2.6 or newer in the 2.x series. `/follow 42` notifies you by default. Pass `"context"` as the second argument to `subscribe` for the next turn, or `"wake"` to start a turn or queue a follow-up if the agent is busy.

Use a public ID, unique within the namespace. The session branch remembers it, the delivery mode, the cursor and the IDs already seen. With `context`, it also saves the event for your next turn, even if you quit Pi or OMP first.

On resume, `resolve` turns the ID back into a subscription. Keep credentials in `transport`, which opens a fresh connection per watch and reconnect.

## 🚫 What this does not do

It doesn't run your server or pick a transport. Stdio, HTTP, in memory, your call. Unless you ask `runCli` for its `mcp` command. That one is stdio. And it isn't a schema library. TypeBox does that part, this just makes sure every host sees the same one.

## 🛠️ Development

```bash
pnpm install
pnpm lint         # vp lint and vp fmt --check
pnpm typecheck    # tsc over the source and the tests
pnpm test         # vp test run
pnpm build        # obuild, TypeBox bundled into dist
```

## 💛 Thanks

Written with a lot of help from [Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) and [Codex for Open Source](https://developers.openai.com/community/codex-for-oss). Both keep open source maintainers going for free. Cheers <3

## 📄 License

[MIT](./LICENSE)
