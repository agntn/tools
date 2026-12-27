import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  commandName,
  createCli,
  normalizeArgv,
  type CliHost,
  type CliOptions,
} from "../src/cli.ts";
import {
  defineTool,
  invokeTool,
  ToolInputError,
  ToolDefinitionError,
  Type,
  type InputIssue,
  type ToolDefinition,
  type TSchema,
} from "../src/index.ts";
import { demoTools, DemoError, echo, measure, serverInfo } from "./fixtures/demo.ts";

const options: CliOptions = {
  name: "demo",
  version: "1.2.3",
  description: "Demo tools",
  tools: demoTools,
  default: "measure",
  fallback: "echo",
  expected: (error) => error instanceof DemoError,
};

const fixture = fileURLToPath(new URL("fixtures/demo-cli.ts", import.meta.url));
const plainFixture = fileURLToPath(new URL("fixtures/plain-cli.ts", import.meta.url));
const hostFixture = fileURLToPath(new URL("fixtures/host-cli.ts", import.meta.url));
const serverInfoFixture = fileURLToPath(new URL("fixtures/server-info-cli.ts", import.meta.url));
const askFixture = fileURLToPath(new URL("fixtures/ask-cli.ts", import.meta.url));
const peerlessFixture = fileURLToPath(new URL("fixtures/peerless-cli.ts", import.meta.url));

/* What a 2026 client puts in `_meta`, form elicitation declared. */
const envelope = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

/**
 * Runs the CLI in process.
 *
 * @param argv - Words after the executable.
 * @param cli - CLI options.
 * @returns {Promise<{ stdout: string; stderr: string; exitCode: unknown }>} What it printed.
 */
async function run(argv: readonly string[], cli: CliOptions = options) {
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  await createCli(cli).run(argv);
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { stdout, stderr, exitCode };
}

/* Sends raw lines to a fixture's `mcp` and waits for the answer to `id`. */
async function exchange(cli: string, lines: readonly object[], id: number): Promise<unknown> {
  const child = spawn(process.execPath, [cli, "mcp"], { stdio: ["pipe", "pipe", "ignore"] });
  const answer = Promise.withResolvers<unknown>();
  const closed = Promise.withResolvers<void>();
  child.once("close", (code, signal) => {
    closed.resolve();
    answer.reject(
      new Error(`MCP server exited (${signal ?? code}) before answering request ${id}`),
    );
  });
  const timer = setTimeout(() => {
    answer.reject(new Error(`MCP server didn't answer request ${id} within 4 seconds`));
  }, 4000);
  child.on("error", answer.reject);
  child.stdin.on("error", answer.reject);
  child.stdout.on("error", answer.reject);
  child.stdout.setEncoding("utf8");
  let buffer = "";
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    try {
      for (const line of buffer.split("\n").slice(0, -1)) {
        const message = JSON.parse(line) as { id?: unknown };
        if (message.id === id) return answer.resolve(message);
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    } catch (error) {
      answer.reject(error);
    }
  });
  try {
    child.stdin.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    return await answer.promise;
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await closed.promise;
  }
}

/**
 * Runs the fixture CLI as a process.
 *
 * @param argv - Words after the executable.
 * @param input - Bytes for stdin.
 * @returns {ReturnType<typeof spawnSync>} The finished process.
 */
function spawnCli(argv: readonly string[], input?: readonly number[]) {
  return spawnSync(process.execPath, [fixture, ...argv], {
    input: input && Uint8Array.from(input),
    encoding: "utf8",
  });
}

describe("CLI commands", () => {
  it("names a command after the tool without its package prefix, or after its hint", () => {
    expect(commandName(echo)).toBe("echo");
    expect(demoTools.map(commandName)).toEqual(["echo", "measure"]);
  });

  it("reads positionals, flags, integers and booleans into one validated call", async () => {
    expect(await run(["echo", "hi", "--mode", "loud", "--times=2", "--spaced"])).toEqual({
      stdout: "HI HI\n",
      stderr: "",
      exitCode: undefined,
    });
  });

  it("prints null for undefined details with --json", async () => {
    const bare = defineTool({ ...echo, execute: () => ({ content: [], details: undefined }) });
    expect(
      (await run(["echo", "hi", "--json"], { ...options, tools: [bare], default: undefined }))
        .stdout,
    ).toBe("null\n");
  });

  it("escapes what a terminal acts on in --json and keeps the details", async () => {
    const hostile = [0x85, 0x202e, 0x2028, 0x2066].map((point) => String.fromCodePoint(point));
    const details = { text: `a${hostile.join("b")}c` };
    const loud = defineTool({ ...echo, execute: () => ({ content: [], details }) });
    const { stdout } = await run(["echo", "hi", "--json"], {
      ...options,
      tools: [loud],
      default: undefined,
    });
    expect(hostile.some((character) => stdout.includes(character))).toBe(false);
    expect(stdout).toContain(String.raw`\u0085`);
    expect(JSON.parse(stdout)).toEqual(details);
  });

  it("prints details with --json", async () => {
    expect((await run(["echo", "hi", "--times", "2", "--json"])).stdout).toBe(
      `${JSON.stringify({ word: "hi", times: 2 }, null, 2)}\n`,
    );
  });

  it("applies the fallback, the default and the aliases", async () => {
    expect((await run(["hi"])).stdout).toBe("hi\n");
    expect(normalizeArgv(options, [])).toEqual(["measure"]);
    expect(normalizeArgv(options, ["--help"])).toEqual(["--help"]);
    expect(normalizeArgv(options, ["-"])).toEqual(["echo", "-"]);
    expect((await run(["len", "abc"])).stdout).toBe("3\n");
  });

  it("hands the fallback a line that opens with one of its flags", async () => {
    expect(normalizeArgv(options, ["--times", "2", "hi"])).toEqual(["echo", "--times", "2", "hi"]);
    expect((await run(["--times", "2", "hi"])).stdout).toBe("hihi\n");
    expect((await run(["--json", "hi"])).stdout).toBe(
      `${JSON.stringify({ word: "hi", times: 1 }, null, 2)}\n`,
    );
    for (const root of ["--help", "-h", "--version", "-v"]) {
      expect(normalizeArgv(options, [root, "hi"])).toEqual([root, "hi"]);
    }
    expect((await run(["--version"])).stdout).toBe("1.2.3\n");
    const typo = await run(["--tims", "2", "hi"]);
    expect(typo.stderr).toContain("--tims");
    expect(typo.exitCode).toBe(1);
  });

  it("parses JSON for object properties and names a value that is not JSON", async () => {
    expect((await run(["measure", "ab", "--weights", '{"x":2}'])).stdout).toBe("4\n");
    expect(await run(["measure", "ab", "--weights", "{x"])).toEqual({
      stdout: "",
      stderr: "Invalid arguments at --weights: must be JSON\n",
      exitCode: 1,
    });
    for (const weight of ["1.5", '"2"']) {
      expect(await run(["measure", "ab", "--weights", `{"x":${weight}}`])).toEqual({
        stdout: "",
        stderr: "Invalid arguments at /x of --weights: must be integer\n",
        exitCode: 1,
      });
    }
  });

  it("rejects rounded integers inside JSON before the tool sees them", async () => {
    const execute = vi.spyOn(measure, "execute");
    for (const weight of ["9007199254740993", "-9007199254740993", "9".repeat(400)]) {
      expect(await run(["measure", "ab", "--weights", ` {"x":${weight}}`])).toEqual({
        stdout: "",
        stderr:
          "Invalid arguments at --weights: cannot represent an integer in this JSON exactly\n",
        exitCode: 1,
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["measure", "ab", "--weights", '{"x":9007199254740992}'])).stdout).toBe(
      "9007199254740994\n",
    );
  });

  it("rejects JSON overflow even when the tool accepts any array item", async () => {
    const collect = defineTool({
      name: "demo_collect",
      title: "Collect",
      description: "Collect JSON values.",
      effect: "read",
      input: Type.Object({ data: Type.Array(Type.Unknown()) }, { additionalProperties: false }),
      execute: ({ data }) => ({
        content: [{ type: "text", text: JSON.stringify(data) }],
        details: null,
      }),
    });
    const execute = vi.spyOn(collect, "execute");
    const cli = { ...options, tools: [collect], default: undefined, fallback: undefined };
    const read = async (data: string) => run(["collect", "--data", data], cli);
    for (const data of ["[1e400]", '[{"value":-1E+309}]', "[1.8e308]"]) {
      expect(await read(data)).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --data: a number in this JSON exceeds the finite range\n",
        exitCode: 1,
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect((await read('[1e308,"1e400",null]')).stdout).toBe('[1e+308,"1e400",null]\n');
  });

  it("refuses a JSON fraction that rounds to zero before integer validation", async () => {
    const execute = vi.spyOn(measure, "execute");
    for (const weight of ["1e-400", "-2E-324", `0.${"0".repeat(324)}1`]) {
      expect(await run(["measure", "ab", "--weights", `{"x":${weight}}`])).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --weights: a nonzero number in this JSON rounds to zero\n",
        exitCode: 1,
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["measure", "ab", "--weights", '{"x":0e-400}'])).stdout).toBe("2\n");
  });

  it("reads number words as decimals and refuses whatever TypeBox would bend", async () => {
    const scale = defineTool({
      name: "demo_scale",
      title: "Scale",
      description: "Scale a count.",
      effect: "read",
      input: Type.Object(
        { count: Type.Integer(), factor: Type.Optional(Type.Number()) },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli = { ...options, tools: [scale], default: undefined, fallback: undefined };
    const scaled = async (count: string, factor = "1") =>
      run(["scale", `--count=${count}`, `--factor=${factor}`], cli);

    expect((await scaled("-5", "1e3")).stdout).toBe('{"count":-5,"factor":1000}\n');
    expect((await scaled("+007", "-.5")).stdout).toBe('{"count":7,"factor":-0.5}\n');
    expect((await scaled("2", "2.")).stdout).toBe('{"count":2,"factor":2}\n');
    expect((await scaled("1", "-0.00E-400")).stdout).toBe('{"count":1,"factor":0}\n');
    expect((await scaled("1", "5e-324")).stdout).toBe('{"count":1,"factor":5e-324}\n');
    for (const factor of ["1e-400", "-.1E-323", `0.${"0".repeat(324)}1`]) {
      expect(await scaled("1", factor)).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --factor: nonzero number rounds to zero\n",
        exitCode: 1,
      });
    }
    expect((await scaled("+09007199254740992")).stdout).toBe(
      '{"count":9007199254740992,"factor":1}\n',
    );
    for (const count of [
      "9007199254740993",
      "-9007199254740993",
      "+09007199254740993",
      "1000000000000000100",
    ]) {
      expect(await scaled(count)).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --count: cannot represent this integer exactly\n",
        exitCode: 1,
      });
    }
    expect((await scaled("1", "9007199254740993")).stderr).toBe(
      "Invalid arguments at --factor: cannot represent this integer exactly\n",
    );
    for (const count of [
      "1.5",
      "2.9",
      "0x10",
      "0b11",
      "1e3",
      "3.0",
      "",
      " 2",
      "1_000",
      "9".repeat(400),
    ]) {
      expect(await scaled(count)).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --count: must be integer\n",
        exitCode: 1,
      });
    }
    for (const factor of [
      "0x10",
      "0o7",
      "",
      " ",
      "Infinity",
      "NaN",
      "1e400",
      "1_0",
      ".",
      `${"9".repeat(200_000)}x`,
    ]) {
      expect(await scaled("1", factor)).toEqual({
        stdout: "",
        stderr: "Invalid arguments at --factor: must be number\n",
        exitCode: 1,
      });
    }
  });

  it("reads a word for a union the way some branch takes it", async () => {
    const pick = defineTool({
      name: "demo_pick",
      title: "Pick",
      description: "Pick a limit.",
      effect: "read",
      input: Type.Object(
        {
          limit: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
          label: Type.Optional(Type.Union([Type.Integer(), Type.String()])),
          size: Type.Optional(Type.Union([Type.Enum(["all"]), Type.Integer()])),
          strict: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          cursor: Type.Optional(Type.Null()),
          level: Type.Optional(Type.Enum([1, 2])),
          depth: Type.Optional(
            Type.Union([Type.Union([Type.Integer(), Type.Null()]), Type.Boolean()]),
          ),
          page: Type.Optional(Type.Unsafe<number | null>({ type: ["integer", "null"] })),
          step: Type.Optional(
            Type.Unsafe<number | boolean>({ oneOf: [{ type: "number" }, { type: "boolean" }] }),
          ),
          floor: Type.Optional(Type.Intersect([Type.Integer(), Type.Number({ minimum: 1 })])),
          code: Type.Optional(Type.Union([Type.String({ pattern: "^[a-z]+$" }), Type.Integer()])),
        },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli = { ...options, tools: [pick], default: undefined, fallback: undefined };
    const picked = async (...argv: readonly string[]) => run(["pick", ...argv], cli);

    expect((await picked("--limit", "2", "--label", "2", "--size", "3")).stdout).toBe(
      '{"limit":2,"label":"2","size":3}\n',
    );
    expect(
      (await picked("--limit", "null", "--size", "all", "--strict", "false", "--cursor", "null"))
        .stdout,
    ).toBe('{"limit":null,"size":"all","strict":false,"cursor":null}\n');
    expect(
      (await picked("--level", "2", "--depth", "2", "--page", "3", "--step", "0.5")).stdout,
    ).toBe('{"level":2,"depth":2,"page":3,"step":0.5}\n');
    expect((await picked("--step", "1e-400")).stderr).toBe(
      "Invalid arguments at --step: nonzero number rounds to zero\n",
    );
    expect((await picked("--floor", "2", "--code", "2")).stdout).toBe('{"floor":2,"code":2}\n');
    expect((await picked("--code", "ab")).stdout).toBe('{"code":"ab"}\n');
    expect((await picked("--label", "9007199254740993")).stdout).toBe(
      '{"label":"9007199254740993"}\n',
    );
    expect((await picked("--limit", "9007199254740993")).stderr).toBe(
      "Invalid arguments at --limit: cannot represent this integer exactly\n",
    );
    expect((await picked("--level", "2.0")).stderr).toBe(
      "Invalid arguments at --level: must be one of 1, 2\n",
    );
    for (const limit of ["1.5", "0x10"]) {
      const { stdout, stderr } = await picked("--limit", limit);
      expect(stdout).toBe("");
      expect(stderr).toContain("Invalid arguments at --limit: must be integer\n");
    }
  });

  it("reads a bare word for a union of a scalar and a list, and JSON for the list", async () => {
    const resolve = defineTool({
      name: "demo_resolve",
      title: "Resolve",
      description: "Resolve threads.",
      effect: "write",
      input: Type.Object(
        {
          threadId: Type.Union([
            Type.String({ minLength: 1 }),
            Type.Array(Type.String(), { minItems: 1 }),
          ]),
          number: Type.Optional(Type.Union([Type.Integer(), Type.Array(Type.Integer())])),
          ref: Type.Optional(
            Type.Union([Type.Integer(), Type.String(), Type.Array(Type.String())]),
          ),
          mode: Type.Optional(Type.Union([Type.Enum(["all"]), Type.Array(Type.String())])),
          filter: Type.Optional(
            Type.Union([
              Type.Null(),
              Type.Object({ q: Type.String() }, { additionalProperties: false }),
            ]),
          ),
        },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli = { ...options, tools: [resolve], default: undefined, fallback: undefined };
    const resolved = async (...argv: readonly string[]) => run(["resolve", ...argv], cli);

    expect((await resolved("--thread-id", "PRRT_abc", "--number", "391")).stdout).toBe(
      '{"threadId":"PRRT_abc","number":391}\n',
    );
    expect((await resolved("--thread-id", "a", "--number", " 9007199254740993 ")).stderr).toBe(
      "Invalid arguments at --number: cannot represent this integer exactly\n",
    );
    expect((await resolved("--thread-id", "a", "--ref", "9007199254740993")).stdout).toBe(
      '{"threadId":"a","ref":"9007199254740993"}\n',
    );
    expect((await resolved("--thread-id", "a", "--number", "[1,9007199254740993]")).stderr).toBe(
      "Invalid arguments at --number: cannot represent an integer in this JSON exactly\n",
    );
    expect((await resolved("--thread-id", "a", "--number", "[1,1e-400]")).stderr).toBe(
      "Invalid arguments at --number: a nonzero number in this JSON rounds to zero\n",
    );
    expect((await resolved("--thread-id", '["1e-400"]')).stdout).toBe('{"threadId":["1e-400"]}\n');
    expect((await resolved("--thread-id", '["9007199254740993"]')).stdout).toBe(
      '{"threadId":["9007199254740993"]}\n',
    );
    expect((await resolved("--thread-id", "123", "--mode", "all")).stdout).toBe(
      '{"threadId":"123","mode":"all"}\n',
    );
    expect((await resolved("--thread-id", '["a","b"]', "--number", "[1,2]")).stdout).toBe(
      '{"threadId":["a","b"],"number":[1,2]}\n',
    );
    expect((await resolved("--thread-id", "null", "--filter", "null")).stdout).toBe(
      '{"threadId":"null","filter":null}\n',
    );
    expect((await resolved("--thread-id", "[]")).stderr).toContain(
      "Invalid arguments at --thread-id: must not have fewer than 1 items\n",
    );
    expect((await resolved("--thread-id", '""')).stderr).toContain(
      "Invalid arguments at --thread-id: must not have fewer than 1 characters\n",
    );
    expect((await resolved("--thread-id", '"PRRT_abc"')).stdout).toBe('{"threadId":"PRRT_abc"}\n');
    expect((await resolved("--thread-id", "a", "--number", "1.5")).stderr).toContain(
      "Invalid arguments at --number: must be integer\n",
    );
    expect(await resolved("--thread-id", "a", "--filter", "{q")).toEqual({
      stdout: "",
      stderr: "Invalid arguments at --filter: must be JSON\n",
      exitCode: 1,
    });
    const help = (await resolved("--help")).stdout;
    expect(help).toContain("--thread-id=<thread-id|json>");
    expect(help).toContain("--number=<number|json>");
    expect(help).toContain("--mode=<all|json>");
    expect(help).toContain("--filter=<json>");
  });

  it("takes a list of text flag again for each item, bare words and all", async () => {
    const fetch = defineTool({
      name: "demo_fetch",
      title: "Fetch",
      description: "Fetch a page.",
      effect: "read",
      input: Type.Object(
        {
          header: Type.Optional(Type.Array(Type.String())),
          id: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
          level: Type.Optional(Type.Array(Type.Enum(["info", "warn"]), { maxItems: 2 })),
          port: Type.Optional(Type.Array(Type.Integer())),
          tag: Type.Optional(Type.Union([Type.Null(), Type.Array(Type.String())])),
          limit: Type.Optional(Type.Integer()),
        },
        { additionalProperties: false },
      ),
      cli: { short: { header: "H" } },
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli = { ...options, tools: [fetch], default: undefined, fallback: undefined };
    const fetched = async (...argv: readonly string[]) => run(["fetch", ...argv], cli);

    expect((await fetched("--header", "A: 1")).stdout).toBe('{"header":["A: 1"]}\n');
    expect((await fetched("--header", "A: 1", "-H", "B: 2", "--header=C: 3")).stdout).toBe(
      '{"header":["A: 1","B: 2","C: 3"]}\n',
    );
    expect((await fetched("--header", '["A: 1","B: 2"]')).stdout).toBe(
      '{"header":["A: 1","B: 2"]}\n',
    );
    expect((await fetched("--header", '["A: 1"]', "--header", "B: 2")).stdout).toBe(
      '{"header":["[\\"A: 1\\"]","B: 2"]}\n',
    );
    expect((await fetched("--header", "")).stdout).toBe('{"header":[""]}\n');
    expect((await fetched("--header", "7", "--header", "null")).stdout).toBe(
      '{"header":["7","null"]}\n',
    );
    expect((await fetched("--header", '{"A":"1"}')).stderr).toBe(
      "Invalid arguments at --header: must be array\n",
    );
    expect((await fetched("--id", "a")).stdout).toBe('{"id":"a"}\n');
    expect((await fetched("--id", "a", "--id", "b")).stdout).toBe('{"id":["a","b"]}\n');
    expect((await fetched("--tag", "null")).stdout).toBe('{"tag":null}\n');
    expect((await fetched("--tag", "x", "--tag", "null")).stdout).toBe('{"tag":["x","null"]}\n');
    expect((await fetched("--level", "info", "--level", "debug")).stderr).toBe(
      "Invalid arguments at value 2 of --level: must be one of info, warn\n",
    );
    expect((await fetched("--level", "info", "--level", "warn", "--level", "info")).stderr).toBe(
      "Invalid arguments at --level: must not have more than 2 items\n",
    );
    expect((await fetched("--port", "1", "--port", "2")).stderr).toBe(
      "Invalid arguments: --port given more than once\n",
    );
    expect((await fetched("--port", "[1,2]")).stdout).toBe('{"port":[1,2]}\n');
    expect((await fetched("--limit", "1", "--limit", "2")).stderr).toBe(
      "Invalid arguments: --limit given more than once\n",
    );
    const help = (await fetched("--help")).stdout;
    expect(help).toContain("-H, --header=<header|json>...");
    expect(help).toContain("--id=<id|json>...");
    expect(help).toContain("--level=<info|warn|json>...");
    expect(help).toContain("--port=<json>\n");
    expect(help).toContain("--limit=<number>\n");
  });

  it("names the bound a number in a union or an intersection missed", async () => {
    const versions = defineTool({
      name: "demo_versions",
      title: "Versions",
      description: "Lists versions.",
      effect: "read",
      input: Type.Object(
        {
          limit: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Enum(["all"])])),
          plain: Type.Optional(Type.Integer({ minimum: 1 })),
          floor: Type.Optional(Type.Intersect([Type.Integer(), Type.Number({ minimum: 1 })])),
        },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli = { ...options, tools: [versions], default: undefined, fallback: undefined };
    const listed = async (...argv: readonly string[]) => run(["versions", ...argv], cli);

    for (const limit of ["0", "-1"]) {
      expect((await listed("--limit", limit)).stderr).toBe(
        [
          "Invalid arguments at --limit: must be >= 1",
          "Invalid arguments at --limit: must be one of all",
          "Invalid arguments at --limit: must match a schema in anyOf",
          "",
        ].join("\n"),
      );
    }
    expect((await listed("--plain", "0")).stderr).toBe(
      "Invalid arguments at --plain: must be >= 1\n",
    );
    expect((await listed("--floor", "0")).stderr).toBe(
      "Invalid arguments at --floor: must be >= 1\n",
    );
    expect((await listed("--limit", "1.5")).stderr).toContain(
      "Invalid arguments at --limit: must be integer\n",
    );
    expect((await listed("--limit", "3", "--floor", "2")).stdout).toBe('{"limit":3,"floor":2}\n');
    expect((await listed("--limit", "all")).stdout).toBe('{"limit":"all"}\n');
  });

  it("fails with the core's validation lines, placed by the words of the line", async () => {
    expect(await run(["echo", "a.b", "--times", "9"])).toEqual({
      stdout: "",
      stderr: [
        'Invalid arguments at <WORD>: must match pattern "^[a-z]+$"',
        "Invalid arguments at --times: must be <= 3",
        "",
      ].join("\n"),
      exitCode: 1,
    });
  });

  describe("schema failures in the words of the line", () => {
    const point = Type.Object(
      { x: Type.Number(), y: Type.Number() },
      { additionalProperties: false },
    );
    const plot = defineTool({
      name: "demo_plot",
      title: "Plot",
      description: "Plots a point.",
      effect: "read",
      input: Type.Object(
        { label: Type.String(), point, limit: Type.Optional(Type.Integer({ minimum: 1 })) },
        { additionalProperties: false },
      ),
      cli: { positional: ["label"] },
      execute: (input) => ({ content: [], details: input }),
    });
    const cli: CliOptions = { ...options, tools: [plot], default: undefined, fallback: undefined };

    it("names a missing positional as the usage does and a missing flag by its spelling", async () => {
      expect(await run(["plot"], cli)).toEqual({
        stdout: "",
        stderr: "Invalid arguments: missing <LABEL>\nInvalid arguments: missing --point\n",
        exitCode: 1,
      });
      expect((await run(["plot", "--help"], cli)).stdout).toContain(
        "USAGE demo plot [OPTIONS] <LABEL>\n",
      );
    });

    it("names the flag whose bound broke and the flag whose JSON did", async () => {
      expect(
        (await run(["plot", "a", "--point", '{"x":1,"y":2,"z":3}', "--limit", "0"], cli)).stderr,
      ).toBe(
        [
          'Invalid arguments at --point: unknown property "z"; takes x, y',
          "Invalid arguments at --limit: must be >= 1",
          "",
        ].join("\n"),
      );
      expect((await run(["plot", "a", "--point", '{"x":1}'], cli)).stderr).toBe(
        "Invalid arguments at --point: must have required properties y\n",
      );
      expect((await run(["plot", "a", "--point", '{"x":1,"y":"2"}'], cli)).stderr).toBe(
        "Invalid arguments at /y of --point: must be number\n",
      );
    });

    it("leaves a failure the executor throws from another tool as that tool said it", async () => {
      const relay = defineTool({
        name: "demo_relay",
        title: "Relay",
        description: "Plots through another tool.",
        effect: "read",
        input: Type.Object({ limit: Type.Integer() }, { additionalProperties: false }),
        execute: async ({ limit }) =>
          await invokeTool(plot, { label: "a", point: { x: 0, y: 0 }, limit }),
      });
      const relayed: CliOptions = { ...cli, tools: [relay] };
      expect((await run(["relay", "--limit", "0"], relayed)).stderr).toBe(
        "Invalid arguments at /limit: must be >= 1\n",
      );
    });

    it("names the flag in a refusal the executor throws itself", async () => {
      const refusal = (issues: readonly InputIssue[]) =>
        new ToolInputError(
          issues.map((issue) => issue.line),
          issues,
        );
      const cipher = defineTool({
        name: "demo_cipher",
        title: "Cipher",
        description: "Shifts text by a key.",
        effect: "read",
        input: Type.Object(
          { text: Type.String(), key: Type.Optional(Type.String()), mode: Type.String() },
          { additionalProperties: false },
        ),
        cli: { positional: ["text"] },
        execute: ({ mode }) => {
          if (mode === "bare") throw new ToolInputError(["Invalid arguments: key and text clash"]);
          throw refusal([
            {
              line: "Invalid arguments at /key: required for vigenere",
              at: "/key",
              problem: "required for vigenere",
            },
            { line: "Invalid arguments at /text: too short", at: "/text", problem: "too short" },
            {
              line: "Invalid arguments at /alphabet: unknown",
              at: "/alphabet",
              problem: "unknown",
            },
          ]);
        },
      });
      const ciphers: CliOptions = { ...cli, tools: [cipher] };
      expect((await run(["cipher", "abc", "--mode", "vigenere"], ciphers)).stderr).toBe(
        [
          "Invalid arguments at --key: required for vigenere",
          "Invalid arguments at <TEXT>: too short",
          "Invalid arguments at /alphabet: unknown",
          "",
        ].join("\n"),
      );
      expect((await run(["cipher", "abc", "--mode", "bare"], ciphers)).stderr).toBe(
        "Invalid arguments: key and text clash\n",
      );
    });
    it("keeps the executor's hint after the flag it names", async () => {
      const archive = defineTool({
        name: "demo_unzip",
        title: "Unzip",
        description: "Opens an archive.",
        effect: "read",
        input: Type.Object(
          { archive: Type.String(), password: Type.Optional(Type.String()) },
          { additionalProperties: false },
        ),
        cli: { positional: ["archive"] },
        execute: ({ archive }) => {
          const hint = "The archive is encrypted, so pass its password";
          const both = "Name the archive and the password it was made with";
          if (archive === "pair") {
            throw new ToolInputError(
              [`Invalid arguments: missing password and archive. ${both}`],
              [
                {
                  line: `Invalid arguments: missing password and archive. ${both}`,
                  at: "",
                  problem: "must have required properties password, archive",
                  missing: ["password", "archive"],
                  hint: both,
                },
              ],
            );
          }
          if (archive === "short") {
            throw new ToolInputError(
              [`Invalid arguments at /password: too short. ${hint}`],
              [
                {
                  line: `Invalid arguments at /password: too short. ${hint}`,
                  at: "/password",
                  problem: "too short",
                  hint,
                },
              ],
            );
          }
          throw new ToolInputError(
            [`Missing required option: password. ${hint}`],
            [
              {
                line: `Missing required option: password. ${hint}`,
                at: "",
                problem: "must have required properties password",
                missing: ["password"],
                hint,
              },
            ],
          );
        },
      });
      const unzip: CliOptions = { ...cli, tools: [archive] };
      expect((await run(["unzip", "secret.zip"], unzip)).stderr).toBe(
        "Invalid arguments: missing --password. The archive is encrypted, so pass its password\n",
      );
      expect((await run(["unzip", "pair"], unzip)).stderr).toBe(
        [
          "Invalid arguments: missing --password",
          "Invalid arguments: missing <ARCHIVE>. Name the archive and the password it was made with",
          "",
        ].join("\n"),
      );
      expect((await run(["unzip", "short"], unzip)).stderr).toBe(
        "Invalid arguments at --password: too short. The archive is encrypted, so pass its password\n",
      );
    });
  });

  it("rejects an unknown option, a repeated one and an extra positional before calling the tool", async () => {
    const execute = vi.spyOn(echo, "execute");
    for (const args of [["--tims", "2"], ["--tims=token=abc"], ["--tims="]]) {
      expect((await run(["echo", "hi", ...args])).stderr).toBe(
        'Invalid arguments: unknown option "--tims"; takes --mode, --times, --spaced, --json\n',
      );
    }
    expect((await run(["echo", "hi", "--times", "2", "--times", "3"])).stderr).toBe(
      "Invalid arguments: --times given more than once\n",
    );
    expect((await run(["echo", "hi", "there"])).stderr).toBe(
      "Invalid arguments: 1 unexpected positional argument\n",
    );
    expect((await run(["echo", "hi", "-times", "2"])).stderr).toBe(
      'Invalid arguments: unknown option "-times"; takes --mode, --times, --spaced, --json\n',
    );
    expect((await run(["echo", "hi", "--no-times", "2"])).stderr).toBe(
      'Invalid arguments: unknown option "--no-times"; takes --mode, --times, --spaced, --json\n',
    );
    expect((await run(["echo", "hi", "--times"])).stderr).toBe(
      "Invalid arguments: --times needs a value\n",
    );
    expect((await run(["echo", "hi", "--spaced=yes"])).stderr).toBe(
      "Invalid arguments: --spaced takes no value; use --spaced or --no-spaced\n",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("names the --no- form when a boolean that defaults to true gets a value", async () => {
    const lift = defineTool({
      name: "demo_lift",
      title: "Lift",
      description: "x",
      effect: "read",
      input: Type.Object(
        { compressed: Type.Optional(Type.Boolean({ default: true })) },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli: CliOptions = { ...options, tools: [lift], default: undefined, fallback: undefined };
    const execute = vi.spyOn(lift, "execute");
    const refusal =
      "Invalid arguments: --compressed takes no value; use --compressed or --no-compressed\n";
    expect((await run(["lift", "--compressed=false"], cli)).stderr).toBe(refusal);
    expect((await run(["lift", "--no-compressed=true"], cli)).stderr).toBe(refusal);
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["lift", "--no-compressed"], cli)).stdout).toBe('{"compressed":false}\n');
  });

  it("takes only the declared kebab spelling of a property", async () => {
    const snake = defineTool({
      name: "demo_snake",
      title: "Snake",
      description: "x",
      effect: "read",
      input: Type.Object(
        { read_only: Type.Optional(Type.String()), maxItems: Type.Optional(Type.Integer()) },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli: CliOptions = { ...options, tools: [snake], default: undefined, fallback: undefined };
    expect((await run(["snake", "--read-only", "x", "--max-items", "2"], cli)).stdout).toBe(
      '{"read_only":"x","maxItems":2}\n',
    );
    for (const word of ["--read_only", "--maxItems"]) {
      expect((await run(["snake", word, "x"], cli)).stderr).toBe(
        `Invalid arguments: unknown option "${word}"; takes --read-only, --max-items, --json\n`,
      );
    }
  });

  it("reads prototype names as plain properties", async () => {
    const proto = defineTool({
      name: "demo_proto",
      title: "Proto",
      description: "x",
      effect: "read",
      input: Type.Object(
        { toString: Type.Optional(Type.String()), constructor: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const cli: CliOptions = { ...options, tools: [proto], default: undefined, fallback: undefined };
    expect(await run(["proto", "--constructor", "x"], cli)).toEqual({
      stdout: '{"constructor":"x"}\n',
      stderr: "",
      exitCode: undefined,
    });
  });

  it("lets stdin feed one argument only", async () => {
    const pair = defineTool({
      name: "demo_pair",
      title: "Pair",
      description: "x",
      effect: "read",
      input: Type.Object({ a: Type.String(), b: Type.String() }, { additionalProperties: false }),
      cli: { positional: ["a", "b"], stdin: ["a", "b"] },
      execute: () => ({ content: [], details: null }),
    });
    const cli: CliOptions = { ...options, tools: [pair], default: undefined, fallback: undefined };
    expect(await run(["pair", "-", "-"], cli)).toEqual({
      stdout: "",
      stderr: "Invalid arguments: stdin can feed one argument, not <A> and <B>\n",
      exitCode: 1,
    });
  });

  it("prints a returned failure on stderr with exit code 1", async () => {
    expect(await run(["echo", "fail"])).toEqual({
      stdout: "",
      stderr: "cannot echo fail\n",
      exitCode: 1,
    });
  });

  it("prints an expected error as one line and lets any other error through", async () => {
    expect(await run(["echo", "known"])).toEqual({
      stdout: "",
      stderr: "known failure\n",
      exitCode: 1,
    });
    await expect(run(["echo", "boom"])).rejects.toThrow("exploded");
  });

  it("keeps an unprintable expected throw on stderr", async () => {
    const thrown = { toString: null };
    const broken = defineTool({
      ...echo,
      execute() {
        throw thrown;
      },
    });
    expect(
      await run(["echo", "word"], {
        ...options,
        commands: [broken],
        expected: (error) => error === thrown,
      }),
    ).toEqual({
      stdout: "",
      stderr: "Could not convert the thrown value to text\n",
      exitCode: 1,
    });
  });

  it("prints the scrubbed causes under an expected error, with --json too", async () => {
    const fallback = defineTool({
      name: "demo_fallback",
      title: "Fallback",
      description: "Fail on the second provider.",
      effect: "read",
      input: Type.Object({}),
      execute() {
        const first = new Error("HTTP 502 from https://a.example/v3/s3cret");
        throw new DemoError("Rate limited\nby b", { cause: first });
      },
    });
    const cli: CliOptions = { ...options, commands: [fallback] };
    const failure = {
      stdout: "",
      stderr: "Rate limited by b\ncaused by: HTTP 502 from https://a.example/REDACTED\n",
      exitCode: 1,
    };
    expect(await run(["fallback"], cli)).toEqual(failure);
    expect(await run(["fallback", "--json"], cli)).toEqual(failure);
  });

  it("strips escape sequences, C1 and bidi controls from the text but keeps its layout", async () => {
    expect((await run(["echo", "escape"])).stdout).toBe(
      `aredb\nnext line\t${String.fromCodePoint(0x1f469, 0x200d, 0x1f4bb)}\n`,
    );
  });

  it("prints a verbatim command's text as written but still cleans its errors", async () => {
    const marks = "a\u200Bb\u202Ec\u2066d\u2069\u200F\u001B[31me\r\n";
    const conceal = defineTool({
      name: "demo_conceal",
      title: "Conceal",
      description: "Hide a word in marks.",
      effect: "read",
      input: Type.Object({ word: Type.String() }, { additionalProperties: false }),
      cli: { positional: ["word"], verbatim: true },
      execute: ({ word }) => ({
        content: [
          {
            type: "text",
            text: word === "fail" ? `no ${marks}` : word === "bare" ? "a\u200Fb" : marks,
          },
        ],
        details: { marks },
        isError: word === "fail",
      }),
    });
    const cli = { ...options, tools: [...demoTools, conceal] };
    expect((await run(["conceal", "key"], cli)).stdout).toBe(marks);
    expect((await run(["conceal", "bare"], cli)).stdout).toBe("a\u200Fb\n");
    expect((await run(["conceal", "key", "--json"], cli)).stdout).toBe(
      `{\n  "marks": "a\u200Bb\\u202ec\\u2066d\\u2069\\u200f\\u001b[31me\\r\\n"\n}\n`,
    );
    expect(await run(["conceal", "fail"], cli)).toEqual({
      stdout: "",
      stderr: "no a\u200Bbcde\n",
      exitCode: 1,
    });
  });

  it("puts the package's commands next to the generated ones and guards them", async () => {
    const ownEcho = defineTool({
      name: "demo_own_echo",
      title: "Own echo",
      description: "Echo it my way.",
      effect: "read",
      input: Type.Object({ word: Type.String() }, { additionalProperties: false }),
      cli: { command: "echo", positional: ["word"] },
      execute: ({ word }) => ({ content: [{ type: "text", text: `own ${word}` }], details: null }),
    });
    const info = defineTool({
      name: "demo_info",
      title: "Info",
      description: "Tell about it.",
      effect: "read",
      input: Type.Object({}),
      cli: { aliases: ["i"] },
      execute() {
        throw new DemoError("no info");
      },
    });
    const cli: CliOptions = { ...options, commands: [ownEcho, info] };
    expect((await run(["echo", "hi"], cli)).stdout).toBe("own hi\n");
    expect(await run(["info"], cli)).toEqual({ stdout: "", stderr: "no info\n", exitCode: 1 });
    expect((await run(["i"], cli)).stderr).toBe("no info\n");
    // The alias of a replaced tool command goes with it, to the fallback.
    const replaced: CliOptions = {
      ...options,
      commands: [{ ...info, cli: { command: "measure" } }],
    };
    expect(normalizeArgv(replaced, ["len"])).toEqual(["echo", "len"]);
  });

  it("prints nothing for no content blocks but a line for an empty text", async () => {
    const quiet = defineTool({
      name: "demo_quiet",
      title: "Quiet",
      description: "Say nothing, or an empty line.",
      effect: "read",
      input: Type.Object({ line: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      execute: ({ line }) => ({
        content: line === true ? [{ type: "text", text: "" }] : [],
        details: { line: line === true },
      }),
    });
    const cli: CliOptions = { ...options, commands: [quiet] };
    expect(await run(["quiet"], cli)).toEqual({ stdout: "", stderr: "", exitCode: undefined });
    expect((await run(["quiet", "--line"], cli)).stdout).toBe("\n");
    expect((await run(["quiet", "--json"], cli)).stdout).toBe('{\n  "line": false\n}\n');
  });

  it("tells a command whether --json asked for the details", async () => {
    const rows = defineTool({
      name: "demo_rows",
      title: "Rows",
      description: "Stream rows, or answer them as details.",
      effect: "read",
      input: Type.Object({ raw: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      execute({ raw }, { host }) {
        const json = (host as CliHost | undefined)?.json === true;
        if (raw === true && json) {
          return {
            content: [{ type: "text", text: "--raw writes bytes, --json can't follow" }],
            details: null,
            isError: true,
          };
        }
        if (json) return { content: [], details: { rows: ["a", "b"] } };
        process.stdout.write("a\nb\n");
        return { content: [], details: null };
      },
    });
    const cli: CliOptions = { ...options, commands: [rows] };
    expect((await run(["rows"], cli)).stdout).toBe("a\nb\n");
    expect((await run(["rows", "--json"], cli)).stdout).toBe(
      '{\n  "rows": [\n    "a",\n    "b"\n  ]\n}\n',
    );
    expect(await run(["rows", "--raw", "--json"], cli)).toEqual({
      stdout: "",
      stderr: "--raw writes bytes, --json can't follow\n",
      exitCode: 1,
    });
  });

  it("hands a generated command the same host and a call off the CLI none", async () => {
    const seen: unknown[] = [];
    const peek = defineTool({
      name: "demo_peek",
      title: "Peek",
      description: "Look at the host.",
      effect: "read",
      input: Type.Object({}),
      execute(_input, { host }) {
        seen.push(host);
        return { content: [], details: null };
      },
    });
    await run(["peek"], { ...options, tools: [...demoTools, peek] });
    await run(["peek", "--json"], { ...options, tools: [...demoTools, peek] });
    await invokeTool(peek, {});
    expect(seen).toEqual([{ cli: true, json: false }, { cli: true, json: true }, undefined]);
  });
});

/* Runs the CLI with stderr on a terminal `columns` wide, or off one. */
async function runOnTerminal(
  { tty, columns = 80 }: Readonly<{ tty: boolean; columns?: number }>,
  argv: readonly string[],
  cli: CliOptions,
) {
  const before = { isTTY: process.stderr.isTTY, columns: process.stderr.columns };
  Object.assign(process.stderr, { isTTY: tty, columns });
  try {
    return await run(argv, cli);
  } finally {
    Object.assign(process.stderr, before);
  }
}

describe("CLI progress", () => {
  const slow = defineTool({
    name: "demo_slow",
    title: "Slow",
    description: "Take a while, say so, and fail on request.",
    effect: "read",
    input: Type.Object({ fail: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
    execute({ fail }, { progress }) {
      progress?.("Hashing block 1", { progress: 1, total: 2 });
      progress?.("Nearly\u001B[2J\nthere");
      if (fail === true) throw new DemoError("disk on fire");
      return { content: [{ type: "text", text: "done" }], details: null };
    },
  });
  const cli: CliOptions = { ...options, tools: [...demoTools, slow] };

  it("rewrites one stderr line on a terminal and wipes it before the answer", async () => {
    expect(await runOnTerminal({ tty: true }, ["slow"], cli)).toEqual({
      stdout: "done\n",
      stderr: `Hashing block 1 (1/2)\r${" ".repeat(21)}\rNearly there\r${" ".repeat(12)}\r`,
      exitCode: undefined,
    });
  });

  it("wipes the line before an error and cuts it to the terminal width", async () => {
    expect(await runOnTerminal({ tty: true, columns: 8 }, ["slow", "--fail"], cli)).toEqual({
      stdout: "",
      stderr: `Hashing\r${" ".repeat(7)}\rNearly \r${" ".repeat(7)}\rdisk on fire\n`,
      exitCode: 1,
    });
  });

  const wide = defineTool({
    name: "demo_wide",
    title: "Wide",
    description: "Report progress in wide characters.",
    effect: "read",
    input: Type.Object({}),
    execute(_input, { progress }) {
      progress?.("123456e\u0301!");
      progress?.("日本語のテキスト");
      progress?.("👍🏽 ok");
      progress?.("1\uFE0F\u20E32\uFE0F\u20E33\uFE0F\u20E34\uFE0F\u20E3");
      progress?.("");
      return { content: [{ type: "text", text: "done" }], details: null };
    },
  });
  const wideCli = { ...options, tools: [...demoTools, wide] };

  it("counts the cells wide characters and emoji take, and an empty line clears", async () => {
    expect(await runOnTerminal({ tty: true, columns: 8 }, ["wide"], wideCli)).toEqual({
      stdout: "done\n",
      stderr: `123456e\u0301\r${" ".repeat(7)}\r日本語\r${" ".repeat(6)}\r👍🏽 ok\r${" ".repeat(7)}\r1\uFE0F\u20E32\uFE0F\u20E33\uFE0F\u20E3\r${" ".repeat(6)}\r`,
      exitCode: undefined,
    });
  });

  it("waits for non-ASCII progress before building the grapheme segmenter", async () => {
    const original = Intl.Segmenter;
    let built = 0;
    class CountedSegmenter extends original {
      constructor(locales?: string, segmenterOptions?: Readonly<Intl.SegmenterOptions>) {
        super(locales, segmenterOptions);
        built += 1;
      }
    }
    Object.defineProperty(Intl, "Segmenter", { value: CountedSegmenter });
    vi.resetModules();
    try {
      const fresh = await import("../src/cli.ts");
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await fresh.createCli(cli).run(["--help"]);
      const afterHelp = built;
      const before = { isTTY: process.stderr.isTTY, columns: process.stderr.columns };
      Object.assign(process.stderr, { isTTY: true, columns: 80 });
      try {
        await fresh.createCli(cli).run(["slow"]);
        expect(built).toBe(0);
        await fresh.createCli(wideCli).run(["wide"]);
        await fresh.createCli(wideCli).run(["wide"]);
      } finally {
        Object.assign(process.stderr, before);
      }
      expect({ afterHelp, built }).toEqual({ afterHelp: 0, built: 1 });
    } finally {
      Object.defineProperty(Intl, "Segmenter", { value: original });
      vi.resetModules();
    }
  });

  it("keeps a pipe to the answer alone", async () => {
    expect(await runOnTerminal({ tty: false }, ["slow"], cli)).toEqual({
      stdout: "done\n",
      stderr: "",
      exitCode: undefined,
    });
  });
});

describe("CLI short flags and rest", () => {
  const find = (cli: NonNullable<Parameters<typeof defineTool>[0]["cli"]>) =>
    defineTool({
      name: "demo_find",
      title: "Find",
      description: "Find a place.",
      effect: "read",
      input: Type.Object(
        {
          query: Type.String({ description: "Place to find" }),
          provider: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Integer()),
          exact: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      cli,
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
  const hints = { rest: "query", short: { provider: "p", limit: "n", exact: "x" } };
  const cli = (tool: ToolDefinition = find(hints)): CliOptions => ({
    ...options,
    tools: [tool],
    default: undefined,
    fallback: undefined,
  });
  const takes = "takes --provider (-p), --limit (-n), --exact (-x), --json";

  it("joins the words left into the rest property and reads short flags anywhere", async () => {
    expect(
      await run(["find", "52", "13", "46.9", "N", "-p", "osm", "-n", "2", "-x"], cli()),
    ).toEqual({
      stdout: '{"query":"52 13 46.9 N","provider":"osm","limit":2,"exact":true}\n',
      stderr: "",
      exitCode: undefined,
    });
    expect(
      (await run(["find", "-n", "1", "Warsaw", "--no-exact", "Old", "Town"], cli())).stdout,
    ).toBe('{"query":"Warsaw Old Town","limit":1,"exact":false}\n');
    expect((await run(["find", "--", "-12", "5"], cli())).stdout).toBe('{"query":"-12 5"}\n');
  });

  it("takes a short flag only as a whole word", async () => {
    const tool = find(hints);
    const execute = vi.spyOn(tool, "execute");
    expect((await run(["find", "-p=osm", "Warsaw"], cli(tool))).stderr).toBe(
      `Invalid arguments: unknown option "-p=…"; ${takes}\n`,
    );
    expect((await run(["find", "-xn", "Warsaw"], cli(tool))).stderr).toBe(
      `Invalid arguments: unknown option "-xn"; ${takes}\n`,
    );
    expect((await run(["find", "Warsaw", "-p", "a", "--provider", "b"], cli(tool))).stderr).toBe(
      "Invalid arguments: --provider given more than once\n",
    );
    expect((await run(["find", "Warsaw", "-p"], cli(tool))).stderr).toBe(
      "Invalid arguments: --provider needs a value\n",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["-pfoo", "-p…"],
    ["-provider", "-p…"],
    ["-pfoo=bar", "-p…"],
    ["-n2", "-n…"],
    ["-xpfoo", "-xp…"],
    ["-xpfoo=bar", "-xp…"],
    ["-xp=foo", "-xp=…"],
    ["-xxn2", "-xxn…"],
    ["-hxpfoo", "-hxp…"],
    ["-xzpfoo", "-xzpfoo"],
  ])("rejects %s and shows %s in the error", async (word, shown) => {
    const tool = find(hints);
    const execute = vi.spyOn(tool, "execute");
    expect(await run(["find", word, "Warsaw"], cli(tool))).toEqual({
      stdout: "",
      stderr: `Invalid arguments: unknown option "${shown}"; ${takes}\n`,
      exitCode: 1,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves a required rest to the core when no word is left", async () => {
    const { stderr, exitCode } = await run(["find", "-n", "1"], cli());
    expect(stderr).toBe("Invalid arguments: missing <QUERY...>\n");
    expect(exitCode).toBe(1);
  });

  it("shows the short flags and the rest in the usage", async () => {
    const { stdout } = await run(["find", "--help"], cli());
    expect(stdout).toContain("USAGE demo find [OPTIONS] <QUERY...>\n");
    expect(stdout).toContain("  -p, --provider=<provider>");
    expect(stdout).toContain("  -x, --[no-]exact");
  });

  it("shows number bounds in help with the signs a refusal uses", async () => {
    const list = defineTool({
      name: "demo_list",
      title: "Demo List",
      description: "List rows.",
      effect: "read",
      input: Type.Object(
        {
          page: Type.Integer({ minimum: 0, description: "Page." }),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Rows." })),
          hours: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          offset: Type.Optional(Type.Integer({ maximum: 0 })),
          ratio: Type.Optional(Type.Number({ exclusiveMaximum: 2 })),
          count: Type.Optional(
            Type.Union([Type.Integer({ minimum: 1 }), Type.Enum(["all"])], {
              description: "Count or all.",
            }),
          ),
          seed: Type.Optional(Type.Number({ description: "Any number." })),
        },
        { additionalProperties: false },
      ),
      execute: (input) => ({ content: [], details: input }),
      cli: { positional: ["page"] },
    });

    const { stdout } = await run(["list", "--help"], cli(list));
    expect(stdout).toContain("  PAGE  Page. (>= 0) (required)\n");
    expect(stdout).toMatch(/--limit=<number> +Rows\. \(>= 1, <= 500\)\n/);
    expect(stdout).toMatch(/--hours=<number> +\(> 0\)\n/);
    expect(stdout).toMatch(/--offset=<number> +\(<= 0\)\n/);
    expect(stdout).toMatch(/--ratio=<number> +\(< 2\)\n/);
    expect(stdout).toMatch(/--count=<count> +Count or all\.\n/);
    expect(stdout).toMatch(/--seed=<number> +Any number\.\n/);

    const refused = await run(["list", "0", "--limit", "501"], cli(list));
    expect(refused.stderr).toContain("at --limit: must be <= 500");
  });

  it("lists a long enum after its description instead of widening every row", async () => {
    const archives = ["auto", "all", "wayback", "arquivo", "webarchiv", "conifer", "memento"];
    const snapshots = defineTool({
      name: "demo_snapshots",
      title: "Snapshots",
      description: "List captures.",
      effect: "read",
      input: Type.Object(
        {
          provider: Type.Optional(Type.Enum(archives, { description: "Archive to ask." })),
          order: Type.Optional(Type.Enum(["newest", "oldest"], { description: "Which end." })),
          mode: Type.Enum(["strict", "loose", "lenient", "permissive", "relaxed"]),
          limit: Type.Optional(Type.Integer({ description: "Most captures." })),
        },
        { additionalProperties: false },
      ),
      cli: { short: { provider: "p" } },
      execute: (input) => ({ content: [], details: input }),
    });
    const { stdout } = await run(["snapshots", "--help"], cli(snapshots));
    expect(stdout.slice(stdout.indexOf("\nOPTIONS\n") + 1)).toBe(
      [
        "OPTIONS",
        "",
        "  -p, --provider=<provider>  Archive to ask. (one of auto, all, wayback, arquivo, webarchiv, conifer, memento)",
        "  --order=<newest|oldest>    Which end.",
        "  --mode=<mode>              (one of strict, loose, lenient, permissive, relaxed) (required)",
        "  --limit=<number>           Most captures.",
        "  --json                     Print the details as JSON instead of the text",
        "  -h, --help                 Show this help",
        "",
      ].join("\n"),
    );
  });

  it("keeps a long enum inline when its flag name would make the cell wider", async () => {
    const levels = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const encode = defineTool({
      name: "demo_encode",
      title: "Encode",
      description: "Encode.",
      effect: "read",
      input: Type.Object(
        { outputEncodingScheme: Type.Optional(Type.Enum(levels)) },
        { additionalProperties: false },
      ),
      execute: (input) => ({ content: [], details: input }),
    });
    const { stdout } = await run(["encode", "--help"], cli(encode));
    expect(stdout).toContain("\n  --output-encoding-scheme=<a|b|c|d|e|f|g|h>\n");
  });

  it("joins the rest into a string enum and lets the core check it", async () => {
    const city = defineTool({
      name: "demo_city",
      title: "City",
      description: "x",
      effect: "read",
      input: Type.Object(
        { name: Type.Enum(["New York", "Los Angeles"]) },
        { additionalProperties: false },
      ),
      cli: { rest: "name" },
      execute: ({ name }) => ({ content: [{ type: "text", text: name }], details: null }),
    });
    expect((await run(["city", "New", "York"], cli(city))).stdout).toBe("New York\n");
    expect((await run(["city", "Paris"], cli(city))).exitCode).toBe(1);
  });

  describe("on an array", () => {
    const search = (words: TSchema, required = false) =>
      defineTool({
        name: "demo_search",
        title: "Search",
        description: "Search for words.",
        effect: "read",
        input: Type.Object(
          {
            digest: Type.String(),
            words: required ? words : Type.Optional(words),
            limit: Type.Optional(Type.Integer()),
          },
          { additionalProperties: false },
        ),
        cli: { positional: ["digest"], rest: "words" },
        execute: (input) => ({
          content: [{ type: "text", text: JSON.stringify(input) }],
          details: null,
        }),
      });
    const strings = search(Type.Array(Type.String(), { minItems: 1 }));

    it("keeps one item per word, a space inside a word included", async () => {
      expect(
        (await run(["search", "ab12", "jacque fresco", "--limit", "3", "venus"], cli(strings)))
          .stdout,
      ).toBe('{"digest":"ab12","words":["jacque fresco","venus"],"limit":3}\n');
      expect((await run(["search", "ab12", "--", "-12", "", "--limit"], cli(strings))).stdout).toBe(
        '{"digest":"ab12","words":["-12","","--limit"]}\n',
      );
    });

    it("leaves an optional array out when no word is left", async () => {
      expect((await run(["search", "ab12"], cli(strings))).stdout).toBe('{"digest":"ab12"}\n');
      expect((await run(["search", "--help"], cli(strings))).stdout).toContain(
        "USAGE demo search [OPTIONS] <DIGEST> [WORDS...]\n",
      );
    });

    it("gives a required array no words as an empty one and lets the core judge it", async () => {
      const any = search(Type.Array(Type.String()), true);
      expect((await run(["search", "ab12"], cli(any))).stdout).toBe(
        '{"digest":"ab12","words":[]}\n',
      );
      const some = search(Type.Array(Type.String(), { minItems: 1 }), true);
      expect((await run(["search", "ab12"], cli(some))).stderr).toContain(
        "Invalid arguments at <WORDS...>: must not have fewer than 1 items\n",
      );
    });

    it("reads each word against the item schema and lets the core check the rest", async () => {
      const colors = search(Type.Array(Type.Enum(["red", "green"]), { maxItems: 2 }));
      expect((await run(["search", "ab12", "red", "green"], cli(colors))).stdout).toBe(
        '{"digest":"ab12","words":["red","green"]}\n',
      );
      expect((await run(["search", "ab12", "red", "blue"], cli(colors))).stderr).toContain(
        "Invalid arguments at word 2 of [WORDS...]: must be one of red, green",
      );
      expect((await run(["search", "ab12", "red", "red", "red"], cli(colors))).stderr).toContain(
        "Invalid arguments at [WORDS...]: must not have more than 2 items\n",
      );
    });

    it("refuses an array whose items are no text", () => {
      expect(() => createCli(cli(search(Type.Array(Type.Integer()))))).toThrow(
        "demo_search: rest property words must be a string or an array of strings",
      );
      expect(() => createCli(cli(search(Type.Array(Type.Array(Type.String())))))).toThrow(
        "demo_search: rest property words must be a string or an array of strings",
      );
      expect(() =>
        createCli(cli(search(Type.Array(Type.Union([Type.Integer(), Type.Null()]))))),
      ).toThrow("demo_search: rest property words must be a string or an array of strings");
      expect(() =>
        createCli(
          cli(
            search(
              Type.Array(Type.Union([Type.String({ maxLength: 3 }), Type.Enum(["long word"])])),
            ),
          ),
        ),
      ).not.toThrow();
    });
  });

  it("rejects short and rest hints the schema cannot take", () => {
    const build = (hint: Parameters<typeof find>[0]) => () => createCli(cli(find(hint)));
    expect(build({ rest: "limit" })).toThrow(
      "demo_find: rest property limit must be a string or an array of strings",
    );
    expect(build({ rest: "nope" })).toThrow("demo_find: cli hint names unknown property nope");
    expect(build({ positional: ["query"], rest: "query" })).toThrow(
      "demo_find: cli hint lists positional query twice",
    );
    expect(build({ positional: ["provider"], rest: "query" })).toThrow(
      "demo_find: required positional query comes after an optional one",
    );
    expect(build({ short: { nope: "z" } })).toThrow(
      "demo_find: cli hint names unknown property nope",
    );
    expect(build({ rest: "query", short: { query: "q" } })).toThrow(
      "demo_find: positional property query takes no short flag",
    );
    for (const letter of ["", "pp", "1", "-", "é"]) {
      expect(build({ short: { provider: letter } })).toThrow(/must match/);
    }
    expect(build({ short: { provider: "h" } })).toThrow(
      "demo_find: property provider takes -h, which asks for help",
    );
    expect(build({ short: { provider: "p", limit: "p" } })).toThrow(
      "demo_find: properties provider and limit both answer to -p",
    );
  });
});

describe("CLI flag aliases", () => {
  const list = defineTool({
    name: "chains_list",
    title: "List chains",
    description: "List chains.",
    effect: "read",
    input: Type.Object(
      {
        family: Type.Optional(Type.String()),
        query: Type.Optional(Type.String()),
        provider: Type.Optional(Type.String()),
        exact: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    cli: {
      positional: ["family", "query"],
      flags: { family: ["type", "family"], provider: ["source"], exact: ["strict"] },
    },
    execute: (input) => ({
      content: [{ type: "text", text: JSON.stringify(input) }],
      details: null,
    }),
  });
  const cli = (tool: ToolDefinition = list): CliOptions => ({
    ...options,
    tools: [tool],
    default: undefined,
    fallback: undefined,
  });
  const stdout = async (argv: readonly string[]) => (await run(argv, cli())).stdout;

  it("keeps an old flag name on a positional", async () => {
    for (const argv of [
      ["list", "utxo"],
      ["list", "--type", "utxo"],
      ["list", "--type=utxo"],
      ["list", "--family", "utxo"],
    ]) {
      expect(await stdout(argv)).toBe('{"family":"utxo"}\n');
    }
  });

  it("hands the place of a positional set by its flag to the next one", async () => {
    expect(await stdout(["list", "--type", "utxo", "btc"])).toBe(
      '{"family":"utxo","query":"btc"}\n',
    );
    expect(await stdout(["list", "btc", "--type", "utxo"])).toBe(
      '{"family":"utxo","query":"btc"}\n',
    );
    expect(await stdout(["list", "--type", "utxo", "-5"])).toBe('{"family":"utxo","query":"-5"}\n');
    expect((await run(["list", "evm", "btc", "--type", "utxo"], cli())).stderr).toBe(
      "Invalid arguments: 1 unexpected positional argument\n",
    );
    expect((await run(["list", "--type", "utxo", "btc", "-5"], cli())).stderr).toBe(
      'Invalid arguments: unknown option "-5"; takes --provider, --exact, --json\n',
    );
  });

  it("counts a list positional set by its flag twice as one place", async () => {
    const tags = defineTool({
      name: "chains_list",
      title: "List chains",
      description: "List chains.",
      effect: "read",
      input: Type.Object(
        { family: Type.Optional(Type.Array(Type.String())), query: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
      cli: { positional: ["family", "query"], flags: { family: ["type"] } },
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    expect((await run(["list", "--type", "a", "--type", "b", "-5"], cli(tags))).stdout).toBe(
      '{"family":["a","b"],"query":"-5"}\n',
    );
    expect((await run(["list", "--type", "a", "--type", "b", "x", "-5"], cli(tags))).stderr).toBe(
      'Invalid arguments: unknown option "-5"; takes --json\n',
    );
  });

  it("keeps old names on options and booleans", async () => {
    expect(await stdout(["list", "--source", "osm", "--strict"])).toBe(
      '{"provider":"osm","exact":true}\n',
    );
    expect(await stdout(["list", "--no-strict"])).toBe('{"exact":false}\n');
    expect(await stdout(["list", "--provider", "osm", "--no-exact"])).toBe(
      '{"provider":"osm","exact":false}\n',
    );
  });

  it("names the old flag the line used when it fails", async () => {
    const tool = cli();
    const execute = vi.spyOn(list, "execute");
    const stderr = async (argv: readonly string[]) => (await run(argv, tool)).stderr;
    expect(await stderr(["list", "--source", "a", "--provider", "b"])).toBe(
      "Invalid arguments: --provider given more than once\n",
    );
    expect(await stderr(["list", "--type", "a", "--type", "b"])).toBe(
      "Invalid arguments: --type given more than once\n",
    );
    expect(await stderr(["list", "--type"])).toBe("Invalid arguments: --type needs a value\n");
    expect(await stderr(["list", "--no-strict", "--no-strict"])).toBe(
      "Invalid arguments: --strict given more than once\n",
    );
    expect(await stderr(["list", "--strict=yes"])).toBe(
      "Invalid arguments: --strict takes no value; use --strict or --no-strict\n",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves the old names out of the help and the unknown option line", async () => {
    const { stdout: help } = await run(["list", "--help"], cli());
    expect(help).toContain("USAGE demo list [OPTIONS] [FAMILY] [QUERY]\n");
    for (const old of ["--type", "--family", "--source", "--strict"])
      expect(help).not.toContain(old);
    expect((await run(["list", "evm", "btc", "--nope"], cli())).stderr).toBe(
      'Invalid arguments: unknown option "--nope"; takes --provider, --exact, --json\n',
    );
  });

  it("rejects old names that clash or can't be typed", () => {
    const build = (flags: Readonly<Record<string, readonly string[]>>) => () =>
      createCli(cli({ ...list, cli: { positional: ["family"], flags } }));
    expect(build({ nope: ["x"] })).toThrow("chains_list: cli hint names unknown property nope");
    expect(build({ family: "type" } as unknown as Record<string, string[]>)).toThrow(
      "chains_list: flags of family must be a list of names",
    );
    expect(build({ provider: ["exact"] })).toThrow(
      "chains_list: properties provider and exact both answer to --exact",
    );
    expect(build({ family: ["source"], provider: ["source"] })).toThrow(
      "chains_list: properties family and provider both answer to --source",
    );
    expect(build({ exact: ["provider"] })).toThrow(
      "chains_list: properties provider and exact both answer to --provider",
    );
    expect(build({ provider: ["provider"] })).toThrow(
      "chains_list: property provider answers to --provider twice",
    );
    expect(build({ family: ["type", "type"] })).toThrow(
      "chains_list: property family answers to --type twice",
    );
    expect(build({ query: ["json"] })).toThrow(
      "chains_list: property query takes the reserved flag --json",
    );
    expect(build({ provider: ["Source"] })).toThrow(/gives the flag "Source", which must match/);
    expect(build({ exact: ["no-strict"] })).toThrow(
      "chains_list: boolean property exact cannot take a flag starting with no-",
    );
    expect(build({ exact: ["cached"], provider: ["no-cached"] })).toThrow(
      "chains_list: properties provider and exact both answer to --no-cached",
    );
  });
});

describe("CLI dashed text", () => {
  const decode = defineTool({
    name: "demo_decode",
    title: "Decode",
    description: "Decode a text.",
    effect: "read",
    input: Type.Object(
      {
        cipher: Type.String(),
        text: Type.Optional(Type.String()),
        key: Type.Optional(Type.String()),
        strict: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    cli: { positional: ["cipher", "text"], short: { key: "k" } },
    execute: (input) => ({
      content: [{ type: "text", text: JSON.stringify(input) }],
      details: null,
    }),
  });
  const cli: CliOptions = { ...options, tools: [decode], default: undefined, fallback: undefined };
  const takes = "takes --key (-k), --strict, --json";

  it("reads a dashed word that spells no option as the next free positional", async () => {
    expect(await run(["decode", "morse", "-.-. .- -"], cli)).toEqual({
      stdout: `{"cipher":"morse","text":"-.-. .- -"}\n`,
      stderr: "",
      exitCode: undefined,
    });
    expect((await run(["decode", "-----BEGIN PGP MESSAGE-----", "--strict"], cli)).stdout).toBe(
      `{"cipher":"-----BEGIN PGP MESSAGE-----","strict":true}\n`,
    );
    expect((await run(["decode", "pgp", "-k", "-5", "--", "-k"], cli)).stdout).toBe(
      `{"cipher":"pgp","text":"-k","key":"-5"}\n`,
    );
    expect((await run(["decode", "-.-.", "-k", "x", "morse", "--no-strict"], cli)).stdout).toBe(
      `{"cipher":"-.-.","text":"morse","key":"x","strict":false}\n`,
    );
  });

  it("keeps refusing a dashed word once the plain words fill the positionals", async () => {
    const execute = vi.spyOn(decode, "execute");
    expect((await run(["decode", "morse", "hi", "-.-."], cli)).stderr).toBe(
      `Invalid arguments: unknown option "-.-."; ${takes}\n`,
    );
    expect((await run(["decode", "morse", "--kye", "x"], cli)).stderr).toBe(
      `Invalid arguments: unknown option "--kye"; ${takes}\n`,
    );
    expect((await run(["decode", "morse", "-.-.", "--kye", "x", "--strict"], cli)).stderr).toBe(
      [
        `Invalid arguments: unknown option "-.-."; ${takes}`,
        `Invalid arguments: unknown option "--kye"; ${takes}`,
        "",
      ].join("\n"),
    );
    expect((await run(["decode", "morse", "-.-.", "--", "x"], cli)).stderr).toBe(
      `Invalid arguments: unknown option "-.-."; ${takes}\n`,
    );
    expect((await run(["decode", "morse", "-k"], cli)).stderr).toBe(
      "Invalid arguments: --key needs a value\n",
    );
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["decode", "morse", "-h"], cli)).stdout).toContain("USAGE demo decode");
  });

  it("keeps dashed words out of a plain positional", async () => {
    const plain = { ...decode, cli: { ...decode.cli, plain: ["cipher"] } };
    const strict: CliOptions = { ...cli, tools: [plain] };
    const execute = vi.spyOn(plain, "execute");
    expect(await run(["decode", "--withPubkey"], strict)).toEqual({
      stdout: "",
      stderr: `Invalid arguments: unknown option "--withPubkey"; ${takes}\n`,
      exitCode: 1,
    });
    expect((await run(["decode", "-.-.", "morse"], strict)).stderr).toBe(
      `Invalid arguments: unknown option "-.-."; ${takes}\n`,
    );
    expect((await run(["decode", "-.-.", "--kye", "x"], strict)).stderr).toBe(
      [
        `Invalid arguments: unknown option "-.-."; ${takes}`,
        `Invalid arguments: unknown option "--kye"; ${takes}`,
        "",
      ].join("\n"),
    );
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["decode", "morse", "-.-. .- -"], strict)).stdout).toBe(
      `{"cipher":"morse","text":"-.-. .- -"}\n`,
    );
    expect((await run(["decode", "-k", "x", "--", "-5"], strict)).stdout).toBe(
      `{"cipher":"-5","key":"x"}\n`,
    );
  });

  it("points a positional spelled as a flag at its place on the line", async () => {
    const plain = { ...decode, cli: { ...decode.cli, plain: ["cipher"] } };
    const strict: CliOptions = { ...cli, tools: [plain] };
    const execute = vi.spyOn(plain, "execute");
    expect(await run(["decode", "--cipher", "morse"], strict)).toEqual({
      stdout: "",
      stderr: "Invalid arguments: <CIPHER> is positional, so give it without --cipher\n",
      exitCode: 1,
    });
    expect((await run(["decode", "--cipher=morse"], strict)).stderr).toBe(
      "Invalid arguments: <CIPHER> is positional, so give it without --cipher\n",
    );
    expect((await run(["decode", "morse", "hi", "--text"], cli)).stderr).toBe(
      "Invalid arguments: [TEXT] is positional, so give it without --text\n",
    );
    expect((await run(["decode", "morse", "hi", "--kye"], cli)).stderr).toBe(
      `Invalid arguments: unknown option "--kye"; ${takes}\n`,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects a positional spelled as a flag even when it could be dashed text", async () => {
    const execute = vi.spyOn(decode, "execute");
    for (const word of ["--cipher", "--cipher=morse"]) {
      expect(await run(["decode", word], cli)).toEqual({
        stdout: "",
        stderr: "Invalid arguments: <CIPHER> is positional, so give it without --cipher\n",
        exitCode: 1,
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect((await run(["decode", "--", "--cipher=morse"], cli)).stdout).toBe(
      '{"cipher":"--cipher=morse"}\n',
    );
  });

  it("refuses dashed words in a plain rest and leaves the plain ones alone", async () => {
    const search = defineTool({
      name: "demo_search",
      title: "Search",
      description: "Search for words.",
      effect: "read",
      input: Type.Object(
        { digest: Type.String(), words: Type.Array(Type.String()) },
        { additionalProperties: false },
      ),
      cli: { positional: ["digest"], rest: "words", plain: ["words"] },
      execute: (input) => ({
        content: [{ type: "text", text: JSON.stringify(input) }],
        details: null,
      }),
    });
    const words: CliOptions = { ...cli, tools: [search] };
    expect((await run(["search", "-ab12", "venus"], words)).stdout).toBe(
      `{"digest":"-ab12","words":["venus"]}\n`,
    );
    expect((await run(["search", "ab12", "-venus"], words)).stderr).toBe(
      'Invalid arguments: unknown option "-venus"; takes --json\n',
    );
  });

  it("rejects a plain hint on a property that takes no positional word", () => {
    const build = (hints: object) => () =>
      createCli({ ...cli, tools: [{ ...decode, cli: { ...decode.cli, ...hints } }] });
    expect(build({ plain: ["key"] })).toThrow("demo_decode: plain property key must be positional");
    expect(build({ plain: ["nope"] })).toThrow("demo_decode: cli hint names unknown property nope");
  });
});

describe("CLI definitions", () => {
  const tool = (cli: NonNullable<Parameters<typeof defineTool>[0]["cli"]>, json = false) =>
    defineTool({
      name: "demo_bad",
      title: "Bad",
      description: "x",
      effect: "read",
      input: Type.Object(
        json ? { json: Type.String() } : { flag: Type.Boolean(), text: Type.Integer() },
        { additionalProperties: false },
      ),
      cli,
      execute: () => ({ content: [], details: null }),
    });
  const build = async (bad: ReturnType<typeof tool>) =>
    run(["bad"], { ...options, tools: [bad], default: undefined, fallback: undefined });

  it("rejects hints the schema cannot take", async () => {
    await expect(build(tool({ positional: ["nope"] }))).rejects.toThrow(ToolDefinitionError);
    await expect(build(tool({ positional: ["flag"] }))).rejects.toThrow(/cannot be positional/);
    await expect(build(tool({ positional: ["text", "text"] }))).rejects.toThrow(
      /lists positional text twice/,
    );
    await expect(build(tool({ stdin: ["text"] }))).rejects.toThrow(/must be a string/);
    await expect(build(tool({}, true))).rejects.toThrow(/reserved flag --json/);
    for (const word of ["--foo", "-x", "", " lead", "group --foo"]) {
      await expect(build(tool({ command: word }))).rejects.toThrow(/must match/);
      expect(() =>
        createCli({ ...options, tools: [tool({ command: "ok", aliases: [word] })] }),
      ).toThrow(/must match/);
    }
    await expect(build(tool({ command: "one two three" }))).rejects.toThrow(/two words at most/);
    expect(() =>
      createCli({ ...options, tools: [tool({ command: "ok", aliases: ["two words"] })] }),
    ).toThrow(/must match/);
  });

  it("rejects two options read under one spelling", () => {
    const clash = defineTool({
      name: "demo_clash",
      title: "Clash",
      description: "x",
      effect: "read",
      input: Type.Object(
        { cache: Type.Optional(Type.Boolean()), noCache: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
      execute: () => ({ content: [], details: null }),
    });
    expect(() =>
      createCli({ ...options, tools: [clash], default: undefined, fallback: undefined }),
    ).toThrow("demo_clash: properties cache and noCache both answer to --no-cache");
  });

  it("rejects a flag no word can spell and an optional positional before a required one", () => {
    const make = (
      properties: Readonly<Record<string, boolean>>,
      positional: readonly string[] = [],
    ) =>
      defineTool({
        name: "demo_shape",
        title: "Shape",
        description: "x",
        effect: "read",
        input: Type.Object(
          Object.fromEntries(
            Object.entries(properties).map(([key, required]) => [
              key,
              required ? Type.String() : Type.Optional(Type.String()),
            ]),
          ),
          { additionalProperties: false },
        ),
        cli: { positional },
        execute: () => ({ content: [], details: null }),
      });
    const build = (tool: ReturnType<typeof make>) => () =>
      createCli({ ...options, tools: [tool], default: undefined, fallback: undefined });
    for (const key of ["", "a=b", "-x", "a b"]) {
      expect(build(make({ [key]: true }))).toThrow(/must match/);
    }
    expect(build(make({ first: false, second: true }, ["first", "second"]))).toThrow(
      "demo_shape: required positional second comes after an optional one",
    );
    expect(build(make({ first: false, second: true }, ["second", "first"]))).not.toThrow();
  });

  it("rejects a boolean flag starting with no-", () => {
    const negative = defineTool({
      name: "demo_negative",
      title: "Negative",
      description: "x",
      effect: "read",
      input: Type.Object(
        { noCache: Type.Optional(Type.Boolean()) },
        { additionalProperties: false },
      ),
      execute: () => ({ content: [], details: null }),
    });
    expect(() =>
      createCli({ ...options, tools: [negative], default: undefined, fallback: undefined }),
    ).toThrow(/boolean property noCache cannot take a flag starting with no-/);
  });

  it("takes -h only as a whole word and sanitizes --version", async () => {
    expect((await run(["echo", "hi", "-xh"])).stderr).toBe(
      'Invalid arguments: unknown option "-xh"; takes --mode, --times, --spaced, --json\n',
    );
    const forged = `1.0${String.fromCodePoint(10)}FAKE${String.fromCodePoint(0x1b)}[31m`;
    expect((await run(["--version"], { ...options, version: forged })).stdout).toBe("1.0 FAKE\n");
  });

  it("takes a positional whose key is no option name", async () => {
    const json = defineTool({
      name: "demo_json",
      title: "Json",
      description: "x",
      effect: "read",
      input: Type.Object({ json: Type.String() }, { additionalProperties: false }),
      cli: { positional: ["json"] },
      execute: ({ json: text }) => ({ content: [{ type: "text", text }], details: null }),
    });
    const cli: CliOptions = { ...options, tools: [json], default: undefined, fallback: undefined };
    expect((await run(["json", "{}"], cli)).stdout).toBe("{}\n");
  });

  it("gives mcp no --json", async () => {
    const cli: CliOptions = { ...options, mcp: true };
    expect((await run(["mcp", "--json"], cli)).stderr).toBe(
      'Invalid arguments: unknown option "--json"; takes no options\n',
    );
    const { stdout } = await run(["mcp", "--help"], cli);
    expect(stdout).not.toContain("--json");
    expect(stdout).toContain("USAGE demo mcp\n");
  });

  it("sanitizes the usage text", async () => {
    const loud = defineTool({
      ...echo,
      description: `Echo${String.fromCodePoint(0x1b)}[31m red${String.fromCodePoint(0x202e)}x.`,
    });
    const { stdout } = await run(["--help"], { ...options, tools: [loud], default: undefined });
    expect(stdout).toContain("Echo redx.");
    expect([0x1b, 0x202e].some((point) => stdout.includes(String.fromCodePoint(point)))).toBe(
      false,
    );
  });

  it("rejects a derived command name that cannot be dispatched", () => {
    for (const name of ["demo__h", "demo_"]) {
      expect(() => commandName({ ...echo, name })).toThrow(/must match/);
    }
  });

  it("rejects two commands of one name and a default that names none", () => {
    expect(() => createCli({ ...options, tools: [echo, tool({ command: "echo" })] })).toThrow(
      /Two commands are named echo/,
    );
    expect(() => createCli({ ...options, default: "nope" })).toThrow(/no command nope/);
    // `measure` is replaced, so its alias `len` is free for a tool command.
    const len = tool({ command: "len" });
    expect(() =>
      createCli({
        ...options,
        tools: [...demoTools, len],
        commands: [{ ...echo, name: "demo_own_measure", cli: { command: "measure" } }],
      }),
    ).not.toThrow();
  });
});

describe("CLI command groups", () => {
  const servers = (command: string, aliases?: readonly string[]) =>
    defineTool({
      name: `demo_servers_${command.replaceAll(" ", "_")}`,
      title: command,
      description: `Servers ${command}.`,
      effect: "read",
      input: Type.Object(
        { id: Type.Optional(Type.String({ description: "Harness id" })) },
        { additionalProperties: false },
      ),
      cli: { command: `servers ${command}`, positional: ["id"], aliases },
      execute: ({ id }) => ({
        content: [{ type: "text", text: `${command} ${id ?? "all"}` }],
        details: null,
      }),
    });
  const grouped: CliOptions = {
    name: "demo",
    version: "1.2.3",
    description: "Demo tools",
    tools: [echo, servers("list", ["ls"]), servers("add"), measure],
    groups: { servers: { description: "Manage servers", aliases: ["srv"] } },
  };

  it("runs a command by its group and name, an alias at either level", async () => {
    expect((await run(["servers", "list"], grouped)).stdout).toBe("list all\n");
    expect((await run(["servers", "add", "pi"], grouped)).stdout).toBe("add pi\n");
    expect((await run(["srv", "ls", "pi"], grouped)).stdout).toBe("list pi\n");
    expect((await run(["echo", "hi"], grouped)).stdout).toBe("hi\n");
  });

  it("lists a group once, where its first command stood, and its commands in its own help", async () => {
    const root = (await run(["--help"], grouped)).stdout;
    expect(root).toMatch(/^ {2}servers, srv +Manage servers$/m);
    expect(root).not.toContain("list");
    expect(root.indexOf("echo")).toBeLessThan(root.indexOf("servers"));
    expect(root.indexOf("servers")).toBeLessThan(root.indexOf("measure"));
    const group = (await run(["servers", "--help"], grouped)).stdout;
    expect(group).toContain("Manage servers (demo servers v1.2.3)\n");
    expect(group).toContain("USAGE demo servers <command> [OPTIONS]\n");
    expect(group).toContain("  list, ls  Servers list.\n");
    expect(group).toContain("Use demo servers <command> --help");
  });

  it("shows a bare group's usage on stderr and fails, like a bare root", async () => {
    const bare = await run(["servers"], grouped);
    expect(bare.stdout).toBe("");
    expect(bare.stderr).toContain("USAGE demo servers <command> [OPTIONS]");
    expect(bare.stderr).toContain("No command specified\n");
    expect(bare.exitCode).toBe(1);
  });

  it.each([
    { argv: ["--privatekey=secret", "echo"], name: "--privatekey", path: "demo" },
    { argv: ["-kinert", "echo"], name: "-k…", path: "demo" },
    { argv: ["-k=inert", "echo"], name: "-k=…", path: "demo" },
    { argv: ["servers", "-Kfoo=bar", "list"], name: "servers -K…", path: "demo servers" },
    {
      argv: ["servers", "--privatekey=secret", "list"],
      name: "servers --privatekey",
      path: "demo servers",
    },
    { argv: ["servers", "name=value"], name: "servers name=value", path: "demo servers" },
  ])("quotes $name without an inline option value", async ({ argv, name, path }) => {
    expect((await run(argv, grouped)).stderr).toBe(
      `Unknown command "${name}"\nRun ${path} --help for the commands\n`,
    );
  });

  it("names an unknown second word with its group", async () => {
    const typo = await run(["servers", "lsit"], grouped);
    expect(typo.stderr).toBe(
      'Unknown command "servers lsit"\nRun demo servers --help for the commands\n',
    );
    expect(typo.exitCode).toBe(1);
  });

  it("gives a grouped command its full path in the usage", async () => {
    const { stdout } = await run(["servers", "ls", "--help"], grouped);
    expect(stdout).toContain("(demo servers list v1.2.3)");
    expect(stdout).toContain("USAGE demo servers list [OPTIONS] [ID]");
  });

  it("names the group's commands when no description says more", async () => {
    const { stdout } = await run(["--help"], { ...grouped, groups: undefined });
    expect(stdout).toMatch(/^ {2}servers +list, add$/m);
    expect((await run(["servers", "-h"], { ...grouped, groups: undefined })).stdout).toContain(
      "Commands of servers (demo servers v1.2.3)",
    );
  });

  it("takes two words as default and fallback", async () => {
    const both: CliOptions = { ...grouped, default: "servers list", fallback: "servers add" };
    expect(normalizeArgv(both, [])).toEqual(["servers", "list"]);
    expect((await run([], both)).stdout).toBe("list all\n");
    expect((await run(["pi"], both)).stdout).toBe("add pi\n");
    expect(normalizeArgv(both, ["srv", "ls"])).toEqual(["srv", "ls"]);
    expect(() => createCli({ ...grouped, default: "servers" })).toThrow(/no command servers/);
    expect(() => createCli({ ...grouped, fallback: "servers nope" })).toThrow(
      /no command servers nope/,
    );
  });

  it("rejects clashes inside a group and between a group and a command", () => {
    expect(() =>
      createCli({ ...grouped, tools: [servers("list"), servers("add", ["list"])] }),
    ).toThrow(/Two commands are named servers list/);
    const clash = defineTool({ ...echo, name: "demo_servers", cli: { command: "servers" } });
    expect(() => createCli({ ...grouped, tools: [clash, servers("list")] })).toThrow(
      /Two commands are named servers/,
    );
    expect(() => createCli({ ...grouped, groups: { servers: { aliases: ["echo"] } } })).toThrow(
      /Two commands are named echo/,
    );
    expect(() => createCli({ ...grouped, groups: { nope: {} } })).toThrow(/no group nope/);
    expect(() => createCli({ ...grouped, groups: { servers: { aliases: ["--x"] } } })).toThrow(
      /must match/,
    );
  });

  it("keeps commands of one word as they were", () => {
    expect(commandName(servers("list"))).toBe("servers list");
    expect(commandName(echo)).toBe("echo");
  });
});

describe("CLI process", () => {
  it("reads stdin as UTF-8 for a stdin property", () => {
    const answer = spawnCli(["measure", "-"], [...new TextEncoder().encode("zażółć")]);
    expect([answer.stdout, answer.status]).toEqual(["6\n", 0]);
  });

  it("refuses stdin that is not UTF-8 instead of hashing replacement characters", () => {
    const answer = spawnCli(["measure", "-"], [0xff, 0xfe, 0x41]);
    expect([answer.stdout, answer.stderr, answer.status]).toEqual([
      "",
      "Invalid arguments at <TEXT>: stdin is not UTF-8 text\n",
      1,
    ]);
  });

  it("leaves stdout to a package command that answers with no content", () => {
    const answer = spawnSync(process.execPath, [fixture, "gzip-magic"]);
    expect([[...answer.stdout], answer.stderr.length, answer.status]).toEqual([[0x1f, 0x8b], 0, 0]);
    const json = spawnCli(["gzip-magic", "--json"]);
    expect([json.stdout, json.stderr, json.status]).toEqual([
      "",
      'Invalid arguments: unknown option "--json"; takes no options\n',
      1,
    ]);
  });

  it("prints usage and errors without colors into a pipe", () => {
    const help = spawnCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("measure, len");
    expect(help.stdout).not.toContain("\u001B[");
    const bad = spawnCli(["echo", "hi", "--mode", "x"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toBe("Invalid arguments at --mode: must be one of plain, loud\n");
    expect(bad.stderr).not.toContain("\u001B[");
  });

  it.each([
    { argv: ["--help"], status: 0, text: "USAGE demo <command>" },
    { argv: ["echo", "--help"], status: 0, text: "USAGE demo echo" },
    { argv: ["nope"], status: 1, text: 'Unknown command "nope"' },
    { argv: [], status: 1, text: "No command specified" },
  ])("writes no escape sequences for $argv", ({ argv, status, text }) => {
    const answer = spawnSync(process.execPath, [plainFixture, ...argv], {
      env: { ...process.env, NO_COLOR: undefined, TERM: "xterm-256color", FORCE_COLOR: "1" },
      encoding: "utf8",
    });
    expect(answer.status).toBe(status);
    expect(status === 0 ? answer.stdout : answer.stderr).toContain(text);
    expect(`${answer.stdout}${answer.stderr}`).not.toContain(String.fromCodePoint(0x1b));
  });

  it("keeps a forged command word on one line", () => {
    const word = `bad${String.fromCodePoint(10)}forged${String.fromCodePoint(0x202e)}x`;
    const answer = spawnSync(process.execPath, [plainFixture, word], { encoding: "utf8" });
    expect(answer.status).toBe(1);
    expect(answer.stderr).toBe(
      `Unknown command ${JSON.stringify(word).replace(String.fromCodePoint(0x202e), " ")}\nRun demo --help for the commands\n`,
    );
  });

  it("leaves --help after -- to the tool and still answers --help and --version", () => {
    const literal = spawnSync(process.execPath, [plainFixture, "measure", "--", "--help"], {
      encoding: "utf8",
    });
    expect([literal.stdout, literal.status]).toEqual(["6\n", 0]);
    const help = spawnSync(process.execPath, [plainFixture, "echo", "hi", "--help"], {
      encoding: "utf8",
    });
    expect([help.stdout.includes("USAGE demo echo"), help.status]).toEqual([true, 0]);
    const version = spawnSync(process.execPath, [plainFixture, "--version"], { encoding: "utf8" });
    expect(version.stdout).toBe("1.2.3\n");
  });

  it("serves the same tools over MCP with the mcp command", async () => {
    const client = new Client(
      { name: "test", version: "0" },
      { versionNegotiation: { mode: "legacy" } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [fixture, "mcp"] }),
    );
    try {
      expect((await client.listTools()).tools.map((each) => each.name)).toEqual([
        "demo_echo",
        "demo_text_measure",
      ]);
      expect(
        await client.callTool({ name: "demo_echo", arguments: { word: "hi", mode: "loud" } }),
      ).toMatchObject({ content: [{ text: "HI" }] });
      expect(client.getServerVersion()).toEqual({
        name: "demo",
        version: "1.2.3",
        description: "Demo tools",
      });
    } finally {
      await client.close();
    }
  });

  it("finds no request over stdio, only the _meta a call brought along", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [hostFixture, "mcp"] }),
    );
    try {
      const bare = await client.callTool({ name: "demo_host", arguments: {} });
      expect(bare.content).toEqual([
        { type: "text", text: '{"host":false,"request":false,"meta":null}' },
      ]);
      const tagged = await client.callTool({
        name: "demo_host",
        arguments: {},
        _meta: { "ai.opencode/sessionID": "ses_meta" },
      });
      expect(tagged.content).toEqual([
        {
          type: "text",
          text: '{"host":true,"request":false,"meta":{"ai.opencode/sessionID":"ses_meta"}}',
        },
      ]);
    } finally {
      await client.close();
    }
  });

  it("lets a 2026 client listen on mcp and promises nothing it can't send", async () => {
    const client = new Client(
      { name: "test", version: "0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [fixture, "mcp"] }),
    );
    try {
      const subscription = await client.listen({
        toolsListChanged: true,
        resourceSubscriptions: ["file:///x"],
      });
      expect(subscription.honoredFilter).toEqual({});
      expect((await client.listTools()).tools.map((each) => each.name)).toEqual([
        "demo_echo",
        "demo_text_measure",
      ]);
      await subscription.close();
    } finally {
      await client.close();
    }
  });

  it("times out before Vitest when the MCP server stays silent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answer = exchange(askFixture, [], 2);
      vi.advanceTimersByTime(4999);
      await expect(answer).rejects.toThrow("didn't answer request 2 within");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a server exit without waiting for the reply deadline", async () => {
    await expect(exchange(peerlessFixture, [], 2)).rejects.toThrow(
      "exited (1) before answering request 2",
    );
  });

  it("keeps a 2026 client on 2026 when a bare notification follows its discover", async () => {
    const answer = await exchange(
      askFixture,
      [
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope } },
        { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "demo_colour", arguments: {}, _meta: envelope },
        },
      ],
      2,
    );
    expect(answer).toMatchObject({
      result: {
        resultType: "input_required",
        inputRequests: { "ask-0": { method: "elicitation/create" } },
      },
    });
  });

  it("names the missing MCP peer instead of crashing on its import", () => {
    const result = spawnSync(process.execPath, [peerlessFixture, "mcp"], {
      input: "",
      encoding: "utf8",
    });
    expect([result.stdout, result.stderr, result.status]).toEqual([
      "",
      "demo mcp needs @modelcontextprotocol/server, an optional peer. Install it: npm i @modelcontextprotocol/server\n",
      1,
    ]);
  });

  it("introduces the MCP server with the info mcp was given, not the help line", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [serverInfoFixture, "mcp"] }),
    );
    try {
      expect(client.getServerVersion()).toEqual(serverInfo);
      expect((await client.listTools()).tools.map((each) => each.name)).toEqual([
        "demo_echo",
        "demo_text_measure",
      ]);
    } finally {
      await client.close();
    }
  });
});
