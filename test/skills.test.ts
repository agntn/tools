import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtempDisposable,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Client,
  InMemoryTransport,
  ResourceNotFoundError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { createMcpHandler, type ServerExtension } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { createMcpServer } from "../src/mcp.ts";
import { loadPackageSkills } from "../src/skills.ts";
import { serveStdio } from "../src/stdio.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const tempPackage = () => mkdtempDisposable(join(tmpdir(), "tools-skills-"));
const uri = "skill://echo/SKILL.md";
const manifest =
  "---\r\nname: echo\r\ndescription: Echo a word.\r\nlicense: MIT\r\n---\r\nRead references/word.md\r\n";
const word = "Żółw\r\n";

async function addEcho(root: string) {
  const dir = join(root, "skills/echo");
  await mkdir(join(dir, "references"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), manifest);
  await writeFile(join(dir, "references/word.md"), word);
  return dir;
}

async function addCatalog(root: string) {
  const dir = await addEcho(root);
  await mkdir(join(root, "skills/again"));
  await writeFile(
    join(root, "skills/again/SKILL.md"),
    "---\nname: again\ndescription: Repeat.\n---\n",
  );
  return dir;
}

it("serves skills and composed MCP packages from the tarball outside the checkout", async () => {
  await using pkg = await tempPackage();
  const archive = join(pkg.path, "tools.tgz");
  const modules = join(pkg.path, "node_modules");
  const installed = join(modules, "@agntn/tools");
  await mkdir(installed, { recursive: true });
  execFileSync("pnpm", ["--offline", "pack", "--out", archive]);
  execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", installed]);
  await symlink(
    join(import.meta.dirname, "../node_modules/@modelcontextprotocol"),
    join(modules, "@modelcontextprotocol"),
    "junction",
  );
  const skill = await readFile(join(installed, "skills/tools-define/SKILL.md"), "utf8");
  const example = /^```js\r?\n([\s\S]*?)^```/m.exec(skill)?.[1];
  if (!example) throw new Error("Missing JavaScript example in tools-define");
  const output = execFileSync(process.execPath, ["--input-type=module"], {
    cwd: pkg.path,
    input: example,
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(output.trim()).toBe("16\nInvalid arguments at /spiders: must be >= 0");

  await addCatalog(pkg.path);
  for (const exampleName of ["skills", "packages"]) {
    await copyFile(
      join(import.meta.dirname, `copies/${exampleName}.ts`),
      join(pkg.path, "check.mts"),
    );
    execFileSync(process.execPath, ["check.mts"], { cwd: pkg.path, timeout: 15_000 });
  }
}, 30_000);

it("walks pages and reads the package's original files across fresh HTTP servers", async ({
  onTestFinished,
}) => {
  await using pkg = await tempPackage();
  const dir = await addCatalog(pkg.path);
  const image = new Uint8Array([0xff, 0, 0x80]);
  await writeFile(join(dir, "sample.bin"), image);
  const extensions = await loadPackageSkills(pkg.path, { pageSize: 1 });
  const events = new EventsExtension();
  events.registerEvent("word.echoed", {
    emitOnly: true,
    payloadSchema: z.object({ word: z.string() }),
  });
  let pages = 0;
  const other: ServerExtension = {
    id: "example.com/words",
    setup(ctx) {
      ctx.use("skills/list", (request, context, next) => {
        pages++;
        return next(request, context);
      });
      ctx.mcp.registerResource("word", "demo://word", {}, (url) => ({
        contents: [{ uri: url.href, text: "hello" }],
      }));
    },
  };
  const handler = createMcpHandler(() =>
    createMcpServer(serverInfo, [echo], { extensions: [other, ...extensions, events] }),
  );
  const feed = new EventsClientExtension();
  const client = new Client(serverInfo, {
    extensions: [feed],
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: async (input, init) => await handler.fetch(new Request(input, init)),
    }),
  );
  const skills = new SkillsClient(client);
  expect(skills.supported).toBe(true);
  expect(skills.directoryRead).toBe(true);
  expect((await client.listResources()).resources.map((item) => item.uri).sort()).toEqual([
    "demo://word",
    "skill://again/SKILL.md",
    uri,
  ]);
  const { skill } = await skills.get(uri);
  expect((await skills.list()).skills).toEqual([
    expect.objectContaining({ uri: "skill://again/SKILL.md" }),
    skill,
  ]);
  expect(pages).toBe(2);
  expect(skill.frontmatter).toEqual({ name: "echo", description: "Echo a word.", license: "MIT" });
  expect(await skills.read(skill)).toMatchObject({ text: manifest, verified: true });
  expect(await skills.read(skill, "references/word.md")).toMatchObject({
    text: word,
    verified: true,
  });
  expect((await skills.read(skill, "sample.bin")).bytes).toEqual(image);
  expect((await skills.readDirectory("skill://echo/references")).resources).toMatchObject([
    { uri: "skill://echo/references/word.md" },
  ]);
  expect((await client.readResource({ uri: "demo://word" })).contents).toEqual([
    { uri: "demo://word", text: "hello" },
  ]);
  expect((await feed.list()).events).toMatchObject([{ name: "word.echoed" }]);
  expect(await client.callTool({ name: "demo_echo", arguments: { word: "hi" } })).toMatchObject({
    content: [{ text: "hi" }],
  });
});

it("refuses stale, unlisted and noncanonical reads without breaking ordinary tool calls", async ({
  onTestFinished,
}) => {
  await using pkg = await tempPackage();
  const dir = await addEcho(pkg.path);
  const extensions = await loadPackageSkills(pkg.path);
  const client = new Client(serverInfo, { versionNegotiation: { mode: "legacy" } });
  const [reader, writer] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServer(serverInfo, [echo], { extensions }), {
    transport: writer,
  });
  onTestFinished(() => handle.close());
  onTestFinished(() => client.close());
  await client.connect(reader);
  const skills = new SkillsClient(client);
  expect((await client.readResource({ uri })).contents).toMatchObject([{ text: manifest }]);
  await expect(skills.get("skill://missing/SKILL.md")).rejects.toMatchObject({ code: -32602 });
  await writeFile(join(dir, "new.md"), "not listed");
  await expect(client.readResource({ uri: "skill://echo/new.md" })).rejects.toBeInstanceOf(
    ResourceNotFoundError,
  );
  await expect(
    client.readResource({ uri: "skill://echo/references/../SKILL.md" }),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(skills.get("skill://echo/%2e%2e/SKILL.md")).rejects.toMatchObject({ code: -32602 });
  await expect(skills.readDirectory("skill://echo/sub/../references")).rejects.toMatchObject({
    code: -32602,
  });
  await writeFile(join(dir, "SKILL.md"), manifest.replace("Echo", "Send"));
  await expect(client.readResource({ uri })).rejects.toThrow(/changed/);
  const references = join(dir, "references");
  const moved = join(pkg.path, "outside");
  await rename(references, moved);
  await symlink(moved, references, "dir");
  await expect(client.readResource({ uri: "skill://echo/references/word.md" })).rejects.toThrow(
    /could not be read/,
  );
  expect(await client.callTool({ name: "demo_echo", arguments: { word: "hi" } })).toMatchObject({
    content: [{ text: "hi" }],
  });
});

it.for(["empty", "missing"])("leaves Skills out when skills/ is %s", async (state) => {
  await using pkg = await tempPackage();
  if (state === "empty") await mkdir(join(pkg.path, "skills"));
  const extensions = await loadPackageSkills(pkg.path);
  const server = createMcpServer(serverInfo, [echo], { extensions });
  expect(server.server.getCapabilities()).toEqual({ tools: {} });
});

it("rejects relative roots and symlinks at either end of a package path", async () => {
  await expect(loadPackageSkills(".")).rejects.toThrow(/absolute/);
  await using pkg = await tempPackage();
  const dir = await addEcho(pkg.path);
  await using alias = await tempPackage();
  await symlink(join(pkg.path, "skills"), join(alias.path, "skills"), "dir");
  await expect(loadPackageSkills(alias.path)).rejects.toThrow(/directory/);
  await symlink(join(dir, "missing"), join(dir, "link.md"));
  await expect(loadPackageSkills(pkg.path)).rejects.toThrow(/symlink/i);
});

it("rejects mismatched and duplicate names rather than publishing a partial catalog", async () => {
  await using pkg = await tempPackage();
  await addEcho(pkg.path);
  const other = join(pkg.path, "skills/group/echo");
  await mkdir(other, { recursive: true });
  await writeFile(join(other, "SKILL.md"), manifest.replace("name: echo", "name: typo"));
  await expect(loadPackageSkills(pkg.path)).rejects.toThrow(/must match/);
  await writeFile(join(other, "SKILL.md"), manifest);
  await expect(loadPackageSkills(pkg.path)).rejects.toThrow(/Duplicate skill: echo/);
});

it("refuses a resource that shadows a skill even before listing", async ({ onTestFinished }) => {
  await using pkg = await tempPackage();
  await addEcho(pkg.path);
  const extensions = await loadPackageSkills(pkg.path);
  const server = createMcpServer(serverInfo, [echo], { extensions });
  server.registerResource("shadow", uri, {}, () => ({ contents: [{ uri, text: "wrong" }] }));
  const client = new Client(serverInfo, { versionNegotiation: { mode: "legacy" } });
  onTestFinished(() => client.close());
  const [reader, writer] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(writer), client.connect(reader)]);
  await expect(client.readResource({ uri })).rejects.toThrow(/Conflicting skill resource/);
  await expect(client.listResources()).rejects.toThrow(/Conflicting skill resource/);
});
