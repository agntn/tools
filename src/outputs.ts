/** What a declared `output` lets out, shared by MCP's `structuredContent` and Pi's. */

import { Value } from "typebox/value";

import { toolHints } from "./hints.ts";
import type { ToolContent, ToolDefinition, ToolResult } from "./index.ts";

/** The details as data, or the lines that say why they can't go out as data. */
export type DetailsCheck =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly lines: readonly string[];
      /** The tool's own answer, kept when a retry would repeat the call. */
      readonly kept: readonly ToolContent[];
    };

/**
 * Details checked against `output`, so no host gets data lying about its shape.
 *
 * @param tool - Tool that answered.
 * @param result - Its successful result.
 * @returns {DetailsCheck | undefined} The details or the failure; nothing without `output`.
 */
export function checkDetails(tool: ToolDefinition, result: ToolResult): DetailsCheck | undefined {
  const { output } = tool;
  const { details } = result;
  if (output === undefined) return undefined;
  if (Value.Check(output, details)) {
    return { ok: true, value: details as Record<string, unknown> };
  }
  const ran = !toolHints(tool).idempotentHint;
  const follows = result.content.length > 0 ? " Its own answer follows." : "";
  return {
    ok: false,
    lines: [
      `${tool.name} returned details that don't match its output schema`,
      ...[...Value.Errors(output, details)].map(
        (failure) => `at ${failure.instancePath || "/"}: ${failure.message}`,
      ),
      ...(ran ? [`${tool.name} already ran, so don't retry it.${follows}`] : []),
    ],
    kept: ran ? result.content : [],
  };
}
