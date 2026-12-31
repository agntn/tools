/**
 * MCP adapter: serves {@link ToolDefinition}s from an unconnected MCP server.
 */

import {
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
  type Server,
  type StandardSchemaV1,
} from "@modelcontextprotocol/server";

import { byName, refuseStray } from "./by-name.ts";
import { thrownMessage } from "./causes.ts";
import { indexTools, type ToolDefinition } from "./index.ts";
import {
  ANSWER_TIMEOUT,
  askForm,
  callAsking,
  canAsk,
  copyIcons,
  errorResult,
  fillsOpenaiForms,
  listTools,
  mcpHost,
  openaiElicitRequest,
  progressSteps,
  questionRound,
  thrownResult,
  type McpServerInfo,
  type ProgressParams,
} from "./mcp-answers.ts";
import { hostAsk } from "./questions.ts";

/** The line under the reason when a dropped answer may hide a write. */
const DROPPED = "The call's answer was dropped, and it may have run. Check before retrying.";

/** SDK 2.2 has McpServer but no extension types. */
type SdkOptions = NonNullable<ConstructorParameters<typeof McpServer>[1]>;
type SdkExtension = SdkOptions extends { extensions?: readonly (infer Extension)[] }
  ? Readonly<Extension>
  : never;

/** Tool options for {@link createMcpServer}. */
export interface McpServerOptions {
  /** Asked before and after each call: a reason or a throw turns it away, `undefined` doesn't. */
  readonly refuse?: () => string | undefined | PromiseLike<string | undefined>;
  /** Argument repair by tool name, run before validation. A name off the list throws. */
  readonly prepareArguments?: Readonly<Record<string, (args: unknown) => unknown>>;
}

/** Pass `extensions` to get the SDK host, even for an empty list. */
export interface McpExtensionOptions extends McpServerOptions {
  /** SDK extensions to load alongside the tools (SDK 2.5+). */
  readonly extensions?: readonly SdkExtension[];
}

/** A list chosen at runtime can give the transport either server. */
type ServerFor<Options> = Options extends { readonly extensions: readonly SdkExtension[] }
  ? McpServer
  : Options extends (McpServerOptions & { readonly extensions?: undefined }) | undefined
    ? Server
    : Server | McpServer;

export {
  callTool,
  errorResult,
  listTools,
  toolAnnotations,
  type McpCall,
  type McpHost,
  type McpServerInfo,
} from "./mcp-answers.ts";

/**
 * Keep the whole host: HTTP needs it to check the scopes of extension resources.
 *
 * @param info - Server identity and instructions.
 * @param tools - Tools to serve through the adapter.
 * @param options - Extensions, call guard and argument repairs.
 * @returns The SDK host with `extensions`, the underlying `Server` without them.
 * @throws {TypeError} When the SDK can't load extensions.
 * @throws {ToolDefinitionError} When two tools share a name or a repair names none of them.
 */
export function createMcpServer<Options extends McpExtensionOptions | undefined>(
  info: McpServerInfo,
  tools: readonly ToolDefinition[],
  options: Options,
): ServerFor<Options>;
/**
 * Creates an unconnected MCP server exposing the tools.
 *
 * `details` reach the client only from a tool with `output`, as `structuredContent`:
 * clients that see structured output prefer it over `content` and would hide
 * the readable answer. Every fact a follow-up call needs belongs in the text.
 *
 * A progress notification that fails to send goes to `onerror`, never to the tool.
 *
 * A client that declares `elicitation` gets `ask`, through `input_required` on both revisions.
 * A 2026 request carries its capabilities itself, a 2025 one declared them at `initialize`.
 * ChatGPT on 2025 gets `openai/elicitation/create`, the only method it hears.
 *
 * `host` is an {@link McpHost}: the HTTP request on an HTTP transport, the call's `_meta` on any.
 *
 * `refuse` turns calls away. Past a call that isn't idempotent, it says the call may have run.
 *
 * @param info - Name, version and optional title, description, icons, website and instructions.
 * @param tools - Tools to serve.
 * @param options - Call guard and argument repairs.
 * @returns {Server} Unconnected MCP server.
 * @throws {ToolDefinitionError} When two tools share a name or a repair names none of them.
 */
export function createMcpServer(
  info: McpServerInfo,
  tools: readonly ToolDefinition[],
  options?: McpServerOptions,
): Server;
export function createMcpServer(
  info: McpServerInfo,
  tools: readonly ToolDefinition[],
  options: McpExtensionOptions = {},
): Server | McpServer {
  const served = indexTools(tools);
  const { extensions, refuse, prepareArguments } = options;
  refuseStray([...served.keys()], "prepareArguments", prepareArguments);
  const { name, version, title, description, icons, websiteUrl, instructions } = info;
  const host = new McpServer(
    {
      name,
      version,
      title,
      description,
      ...(icons === undefined ? {} : { icons: copyIcons(icons) }),
      websiteUrl,
    },
    { instructions, extensions },
  );
  const { server } = host;
  if (extensions?.length && server.getCapabilities().extensions === undefined) {
    throw new TypeError("MCP extensions require @modelcontextprotocol/server 2.5 or later.");
  }

  server.assertCanSetRequestHandler("tools/list");
  server.assertCanSetRequestHandler("tools/call");
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler("tools/list", () => ({ tools: listTools(tools) }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name: called, arguments: args } = request.params;
    const tool = served.get(called);
    return await guarded(refuse, tool, async () => {
      const prepared = await prepare(tool, byName(prepareArguments, called), args);
      if ("failed" in prepared) return prepared.failed;
      const meta = ctx.mcpReq._meta;
      const progressToken = meta?.progressToken;
      const notify = (params: ProgressParams): void => {
        ctx.mcpReq
          .notify({ method: "notifications/progress", params: { progressToken, ...params } })
          .catch((error: unknown) => {
            server.onerror?.(error instanceof Error ? error : new Error(thrownMessage(error)));
          });
      };
      const envelope = ctx.mcpReq.envelope as Readonly<Record<string, unknown>> | undefined;
      const modern = envelope?.["io.modelcontextprotocol/clientCapabilities"];
      const capabilities = modern ?? server.getClientCapabilities();
      const { signal } = ctx.mcpReq;
      const way = askWay(modern, capabilities);
      const retry = {
        responses: ctx.mcpReq.inputResponses,
        state: stateOf(ctx.mcpReq.requestState()),
      };
      const round = way === "round" ? questionRound(retry, askForm(modern)) : undefined;
      const context = {
        signal,
        ...mcpHost({ request: ctx.http?.req, meta }),
        ...(progressToken === undefined ? {} : { progress: progressSteps(notify) }),
        ...(way === "openai"
          ? {
              ask: hostAsk(
                async (question) =>
                  await ctx.mcpReq.send(openaiElicitRequest(question), ANY_RESULT, {
                    signal,
                    timeout: ANSWER_TIMEOUT,
                  }),
              ),
            }
          : {}),
      };
      return await callAsking({ info, tools, name: called, args: prepared.args, context }, round);
    });
  });

  return extensions === undefined ? server : host;
}

/**
 * Runs a tool's repair. Nothing back becomes `null`, since a call reads `undefined` as `{}`.
 *
 * @param tool - The called tool, absent for an unknown name.
 * @param repair - Its repair, if any.
 * @param args - Arguments as the client sent them.
 * @returns {Promise<{ args: unknown } | { failed: CallToolResult }>} The input, or the throw.
 */
async function prepare(
  tool: ToolDefinition | undefined,
  repair: ((args: unknown) => unknown) | undefined,
  args: unknown,
): Promise<{ readonly args: unknown } | { readonly failed: CallToolResult }> {
  if (tool === undefined || repair === undefined) return { args };
  try {
    return { args: (await repair(args ?? {})) ?? null };
  } catch (error) {
    return { failed: thrownResult(tool, error) };
  }
}

/**
 * Runs the call between the two looks of the guard.
 *
 * @param refuse - The guard, absent when nothing turns calls away.
 * @param tool - The called tool, absent for an unknown name.
 * @param call - The call itself.
 * @returns {Promise<CallToolResult | InputRequiredResult>} The answer, or the guard's reason.
 */
async function guarded(
  refuse: McpServerOptions["refuse"],
  tool: ToolDefinition | undefined,
  call: () => Promise<CallToolResult | InputRequiredResult>,
): Promise<CallToolResult | InputRequiredResult> {
  const before = await reasonOf(refuse);
  if (before !== undefined) return errorResult(before);
  const answer = await call();
  const after = await reasonOf(refuse);
  if (after === undefined) return answer;
  return mayHaveRun(tool, answer) ? errorResult(after, DROPPED) : errorResult(after);
}

/**
 * The guard's reason, a throw counting as one.
 *
 * @param refuse - The guard, absent when nothing turns calls away.
 * @returns {Promise<string | undefined>} The reason, if any.
 */
async function reasonOf(refuse: McpServerOptions["refuse"]): Promise<string | undefined> {
  try {
    return await refuse?.();
  } catch (error) {
    return `refuse failed: ${thrownMessage(error)}`;
  }
}

/**
 * Whether a dropped answer may hide a change. A question comes before any effect.
 *
 * @param tool - The called tool, absent for an unknown name.
 * @param answer - What the call answered.
 * @returns {boolean} Whether a retry could repeat something.
 */
function mayHaveRun(tool: ToolDefinition | undefined, answer: object): boolean {
  if (tool === undefined || "resultType" in answer) return false;
  return !(tool.idempotent ?? tool.effect === "read");
}

/** Any reply passes; `hostAsk` checks it right after. */
const ANY_RESULT: StandardSchemaV1 = {
  "~standard": { version: 1, vendor: "@agntn/tools", validate: (value) => ({ value }) },
};

/**
 * How a call asks: ChatGPT's 2025 method, a round, or not at all.
 *
 * @param modern - Capabilities a 2026 request carries.
 * @param capabilities - Those, or what 2025 declared at `initialize`.
 * @returns {"openai" | "round" | undefined} The way, if any.
 */
function askWay(modern: unknown, capabilities: unknown): "openai" | "round" | undefined {
  if (modern === undefined && fillsOpenaiForms(capabilities)) return "openai";
  return canAsk(capabilities) ? "round" : undefined;
}

/**
 * The echoed `requestState` as text. The SDK hands it over raw, and only text is ours.
 *
 * @param state - What `ctx.mcpReq.requestState()` returned.
 * @returns {string | undefined} The state, if it is a string.
 */
function stateOf(state: unknown): string | undefined {
  return typeof state === "string" ? state : undefined;
}
