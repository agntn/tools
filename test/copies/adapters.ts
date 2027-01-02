/**
 * A tool built from `src` handed to the adapters built into `dist`. Two copies of the package,
 * each with its own TypeBox, the way a docs site and its library meet: both must fit.
 */
import type { Client } from "@modelcontextprotocol/client";
import { toAiTool, toAiTools } from "../../dist/ai.mjs";
import { createCli } from "../../dist/cli.mjs";
import { createEventExtensions, defineEvent } from "../../dist/events.mjs";
import {
  registerOmpEvents,
  registerPiEvents,
  type EventClientOptions,
} from "../../dist/events-client.mjs";
import { toH3Tools } from "../../dist/h3.mjs";
import { toNitroTools } from "../../dist/nitro.mjs";
import { createHttpHandler } from "../../dist/http.mjs";
import {
  defineTool as defineBuiltTool,
  invokeTool,
  validateInput,
  type ToolDefinition,
} from "../../dist/index.mjs";
import { callTool, createMcpServer, listTools } from "../../dist/mcp.mjs";
import { registerOmpTools } from "../../dist/omp.mjs";
import { registerOpencodeTools } from "../../dist/opencode.mjs";
import { registerPiTools } from "../../dist/pi.mjs";
import { registerMcpSkills } from "../../dist/skills-client.mjs";
import { toToolkitTools } from "../../dist/toolkit.mjs";
import { Type, defineTool } from "../../src/index.ts";

const pick = defineTool({
  name: "copies_pick",
  title: "Pick",
  description: "Asks for a color and says it back.",
  effect: "read",
  input: Type.Object({ word: Type.String() }),
  async execute({ word }, { ask }) {
    const answer = await ask?.({
      message: "Which one?",
      schema: Type.Object({ color: Type.Enum(["red", "green"]) }),
    });
    const color = answer?.action === "accept" ? answer.content.color : "none";
    return { content: [{ type: "text", text: `${word} ${color}` }], details: { color } };
  },
});

const repeat = defineTool({
  name: "copies_repeat",
  title: "Repeat",
  description: "Repeats a word.",
  effect: "read",
  input: Type.Object(
    { word: Type.String(), count: Type.Integer(), suffix: Type.Optional(Type.String()) },
    { additionalProperties: false },
  ),
  execute({ word, count, suffix }) {
    return { content: [], details: word.repeat(count) + (suffix ?? "") };
  },
});

const checked = validateInput(repeat, { word: "hi", count: 2 });
if (checked.ok) checked.value.word.repeat(checked.value.count);

const greeting = defineTool({
  name: "copies_greet",
  title: "Greet",
  description: "Says hello.",
  effect: "read",
  input: Type.Object({ name: Type.Optional(Type.String()) }, { additionalProperties: false }),
  execute({ name }) {
    return { content: [], details: `Hello, ${name ?? "world"}` };
  },
});

const tools = [greeting, pick, repeat];
const info = { name: "copies", version: "0.0.0", description: "Two copies." };
const extensions = createEventExtensions([
  defineEvent({
    name: "word.picked",
    description: "A word got a color.",
    history: "replayable",
    input: Type.Object({ word: Type.String() }),
    payload: Type.Object({ word: Type.String() }),
    check({ word }, { cursor }) {
      return cursor === null
        ? { cursor: "0", events: [] }
        : { cursor: "1", events: [{ eventId: "1", data: { word } }] };
    },
  }),
]);

declare const client: Client;
declare const watches: EventClientOptions;
declare const pi: Parameters<typeof registerPiTools>[0];
declare const omp: Parameters<typeof registerOmpTools>[0];
declare const ompOptions: Parameters<typeof registerOmpTools>[2];
declare const opencode: Parameters<typeof registerOpencodeTools>[0];

export const list: readonly ToolDefinition[] = tools;
for (const stored of list) defineBuiltTool(stored);

export const surfaces = [
  createMcpServer(info, tools),
  createMcpServer(info, tools, { extensions }),
  createCli({ ...info, tools, mcp: { ...info, extensions } }),
  listTools(tools),
  callTool({ info, tools, name: pick.name }),
  invokeTool(pick, { word: "hi" }),
  toH3Tools(info, tools),
  toNitroTools(info, tools),
  createHttpHandler({ ...info, version: "0.0.0" }, tools),
  toToolkitTools(info, tools),
  toAiTool(pick),
  toAiTool(repeat),
  toAiTools(tools),
  createCli({ ...info, tools }),
  registerPiEvents(pi, watches),
  registerOmpEvents(omp, watches),
  registerMcpSkills(pi, { demo: client }),
  registerMcpSkills(omp, { demo: client }),
  registerPiTools(pi, tools),
  registerOmpTools(omp, tools, ompOptions),
  registerOpencodeTools(opencode, tools),
];
