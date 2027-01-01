import type { StandardJSONSchemaV1 } from "h3-mcp";
import { defineMcpTool, toolResult, type McpTool } from "nitro-mcp-toolkit";

import { toH3Tools } from "./h3.ts";
import type { ToolDefinition } from "./index.ts";

export type { McpHost } from "./mcp-answers.ts";

/**
 * Leave validation to the handler so errors match other transports.
 *
 * @param schema - The schema advertised by h3-mcp.
 * @returns {StandardJSONSchemaV1} The same schema for either side of the call.
 */
function standard(schema: object): StandardJSONSchemaV1<unknown, Record<string, unknown>> {
  const convert = () => schema as Record<string, unknown>;
  return {
    "~standard": {
      version: 1 as const,
      vendor: "@agntn/tools",
      jsonSchema: { input: convert, output: convert },
    },
  };
}

/**
 * Builds tools for `createMcpHandler` in Nitro and Nuxt MCP Toolkit 1.x.
 *
 * @param info - Server name for tool errors.
 * @param tools - Tools to serve.
 * @returns {McpTool[]} Toolkit definitions in the order given.
 */
export function toNitroTools(
  info: { readonly name: string },
  tools: readonly ToolDefinition[],
): McpTool[] {
  return toH3Tools(info, tools).map(({ inputSchema, outputSchema, handler, ...entry }) =>
    defineMcpTool({
      ...entry,
      inputSchema: standard(inputSchema ?? {}),
      ...(outputSchema === undefined ? {} : { outputSchema: standard(outputSchema) }),
      async handler(args, event) {
        const result = await handler(args, event);
        return "resultType" in result ? result : toolResult(result);
      },
    }),
  );
}
