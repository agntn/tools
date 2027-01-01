import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { ServerExtension } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { createMcpServer } from "../src/mcp.ts";
import { registerMcpSkills, type SkillHost } from "../src/skills-client.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const uri = "skill://echo/SKILL.md";
const ref = "references/word.md";
const fileUri = `skill://echo/${ref}`;
const manifest = "---\nname: echo\ndescription: Repeat a word.\n---\nRead references/word.md\n";

type Fault = "unsupported" | "discovery" | "dynamic" | "digest" | "frontmatter" | "file";

async function connect(fault?: Fault) {
  const reads: unknown[] = [];
  const catalog = await SkillsExtension.load(
    memorySkillFiles({
      "again/SKILL.md": "---\nname: again\ndescription: Repeat.\n---\n",
      "echo/SKILL.md": manifest,
      [`echo/${ref}`]: "Żółw",
    }),
    { pageSize: 1, strict: true },
  );
  const middleware: ServerExtension = {
    id: "example.com/fixture",
    setup(ctx) {
      if (fault === "discovery") {
        ctx.use("skills/list", () => {
          throw new Error("Catalog unavailable");
        });
      }
      if (fault === "dynamic" || fault === "frontmatter") {
        ctx.use("skills/get", async (request, context, next) => {
          const result = await next(request, context);
          const skill = catalog.entries.find((entry) => entry.uri === uri);
          if (fault === "dynamic") return { ...result, skill: { ...skill, resources: "dynamic" } };
          return {
            ...result,
            skill: { ...skill, frontmatter: { name: "echo", description: "Other." } },
          };
        });
      }
      ctx.use("resources/read", async (request, context, next) => {
        const target = request.params?.uri;
        reads.push(target);
        const result = await next(request, context);
        if (fault === "digest" && target === uri) {
          return { ...result, contents: [{ uri, text: manifest.replace("Read", "Drop") }] };
        }
        if (fault === "file" && target === fileUri) {
          return { ...result, contents: [{ uri: fileUri, text: "abcdefg" }] };
        }
        return result;
      });
    },
  };
  const extensions = fault === "unsupported" ? [] : [middleware, catalog];
  const server = createMcpServer(serverInfo, [echo], { extensions });
  const client = new Client(serverInfo, { versionNegotiation: { mode: "legacy" } });
  onTestFinished(() => client.close());
  const [reader, writer] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(writer), client.connect(reader)]);
  return { client, reads };
}

type Command = Parameters<SkillHost["registerCommand"]>[1];

function install(platform: string, servers: Readonly<Record<string, Client>>) {
  const commands = new Map<string, Command>();
  const messages: { content: string; options: unknown }[] = [];
  const prompts: string[] = [];
  const choices: string[] = [];
  const errors: string[] = [];
  const user = { approved: true, session: "first" };
  registerMcpSkills(
    {
      registerCommand(name, command) {
        commands.set(name, command);
      },
      getCommands: () => (platform === "Pi" ? [{ source: "skill", name: "skill:again" }] : []),
      sendMessage(message, options) {
        messages.push({ content: message.content, options });
      },
    },
    servers,
  );
  const context = {
    hasUI: true,
    ...(platform === "OMP" ? { skills: [{ name: "again" }] } : {}),
    sessionManager: { getSessionId: () => user.session },
    ui: {
      select(_title: string, options: readonly string[]) {
        choices.push(...options);
        return Promise.resolve(options.find((option) => option.includes("east")));
      },
      confirm(title: string, message: string) {
        prompts.push(`${title} ${message}`);
        return Promise.resolve(user.approved);
      },
      notify(message: string, level?: string) {
        if (level === "error") errors.push(message);
      },
    },
  };
  function run(name: string, args: string) {
    const command = commands.get(name);
    if (!command) throw new Error(`Missing command: ${name}`);
    return command.handler(args, context);
  }
  return {
    activate: (args = "") => run("mcp-skill", args),
    file: (path: string) => run("mcp-skill-file", path),
    context,
    user,
    choices,
    prompts,
    messages,
    errors,
  };
}

describe.each(["Pi", "OMP"])("%s MCP skills", (platform) => {
  it("offers later pages from both servers without shadowing a host skill", async () => {
    const west = await connect();
    const east = await connect();
    const host = install(platform, { west: west.client, east: east.client });
    host.user.approved = false;
    await host.activate();
    expect(host.choices).toHaveLength(2);
    for (const label of ["west", "east"]) {
      const choice = host.choices.find((option) => option.includes(label));
      expect(choice).toContain(uri);
      expect(choice?.replace(uri, "")).toContain("echo");
      expect(choice).toContain("Repeat a word.");
    }
    expect(host.prompts).toEqual([expect.stringContaining("east")]);
    expect(host.prompts[0]).toContain(uri);
    expect(east.reads).toEqual([]);
    expect(host.messages).toEqual([]);

    host.user.approved = true;
    await host.activate();
    expect(west.reads).toEqual([]);
    expect(east.reads).toEqual([uri]);
    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]?.options).toEqual({ deliverAs: "nextTurn" });
    expect(host.messages[0]?.content).toContain("Read references/word.md");
    expect(host.messages[0]?.content).toContain("east");
    expect(host.messages[0]?.content).toContain(uri);
  });

  it("requires interactive approval for direct activation and each listed file in that session", async () => {
    const { client, reads } = await connect();
    const host = install(platform, { east: client });
    await host.activate(`east ${uri} extra`);
    await host.activate("east skill://again/SKILL.md");
    host.context.hasUI = false;
    await host.activate(`east ${uri}`);
    expect(host.prompts).toEqual([]);
    expect(reads).toEqual([]);
    host.context.hasUI = true;
    host.user.approved = false;
    await host.activate(`east ${uri}`);
    expect(host.prompts).toEqual([expect.stringContaining(uri)]);
    expect(host.prompts[0]).toContain("east");
    expect(reads).toEqual([]);
    host.user.approved = true;
    await host.activate(`east ${uri}`);
    expect(reads).toEqual([uri]);
    host.user.session = "other";
    await host.file(ref);
    host.user.session = "first";
    const before = host.errors.length;
    await host.file("references/missing.md");
    expect(host.errors).toHaveLength(before + 1);
    host.user.approved = false;
    await host.file(ref);
    expect(host.prompts.at(-1)).toContain(fileUri);
    expect(host.prompts.at(-1)).toContain("east");
    expect(reads).toEqual([uri]);
    expect(host.messages).toHaveLength(1);
    host.user.approved = true;
    await host.file(ref);
    expect(reads).toEqual([uri, fileUri]);
    expect(host.messages[1]?.content).toContain("Żółw");
    expect(host.messages[1]?.options).toEqual({ deliverAs: "nextTurn" });
  });

  it.for(["digest", "frontmatter", "file"] as const)("rejects a %s mismatch", async (fault) => {
    const { client, reads } = await connect(fault);
    const host = install(platform, { east: client });
    await host.activate(`east ${uri}`);
    if (fault === "file") await host.file(ref);
    expect(reads).toEqual(fault === "file" ? [uri, fileUri] : [uri]);
    expect(host.errors).toHaveLength(1);
    expect(host.messages).toHaveLength(fault === "file" ? 1 : 0);
  });

  it("refuses dynamic instructions before asking for approval or reading files", async () => {
    const { client, reads } = await connect("dynamic");
    const host = install(platform, { east: client });
    await host.activate(`east ${uri}`);
    expect(host.errors[0]).toContain("dynamic");
    expect(host.prompts).toEqual([]);
    expect(reads).toEqual([]);
    expect(host.messages).toEqual([]);
  });

  it.for(["unsupported", "discovery"] as const)("keeps tools usable on %s", async (fault) => {
    const { client } = await connect(fault);
    const east = await connect();
    const host = install(platform, { west: client, east: east.client });
    await host.activate();
    expect(host.errors[0]).toContain("west");
    expect(host.choices).toHaveLength(1);
    expect(host.messages[0]?.content).toContain("east");
    const result = await client.callTool({ name: "demo_echo", arguments: { word: "hi" } });
    expect(result.isError).not.toBe(true);
    expect(result.content).toMatchObject([{ text: "hi" }]);
  });
});
