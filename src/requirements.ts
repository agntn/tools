import type { ToolDefinition } from "./index.ts";

/** A tool needs one matching runtime and every listed provider and credential. */
export interface ToolRequirements {
  readonly localFiles?: boolean;
  readonly runtimes?: readonly string[];
  readonly providers?: readonly string[];
  readonly credentials?: readonly string[];
}

/** The host reports names, never credential values. */
export interface ToolHost {
  readonly runtime: string;
  readonly localFiles?: boolean;
  readonly providers?: ReadonlySet<string>;
  readonly credentials?: ReadonlySet<string>;
  /** Host policy can narrow the selection, never waive a requirement. */
  readonly allow?: (tool: ToolDefinition) => boolean;
}

/** First unmet condition, for the operator rather than the model. */
export type ToolExclusion = { readonly name: string } & (
  | { readonly reason: "policy" | "localFiles" }
  | { readonly reason: "runtime"; readonly runtime: string }
  | { readonly reason: "provider"; readonly provider: string }
  | { readonly reason: "credential"; readonly credential: string }
);

function exclusion(tool: ToolDefinition, host: ToolHost): ToolExclusion | undefined {
  const { name, requirements } = tool;
  if (host.allow && !host.allow(tool)) return { name, reason: "policy" };
  if (!requirements) return;
  if (requirements.localFiles && !host.localFiles) return { name, reason: "localFiles" };
  if (requirements.runtimes && !requirements.runtimes.includes(host.runtime)) {
    return { name, reason: "runtime", runtime: host.runtime };
  }
  return missingConfiguration(tool, host);
}

function missingConfiguration(tool: ToolDefinition, host: ToolHost): ToolExclusion | undefined {
  const { name, requirements } = tool;
  const provider = requirements?.providers?.find((key) => !host.providers?.has(key));
  if (provider !== undefined) return { name, reason: "provider", provider };
  const credential = requirements?.credentials?.find((key) => !host.credentials?.has(key));
  if (credential !== undefined) return { name, reason: "credential", credential };
  return undefined;
}

/**
 * Pass the same selection to discovery and dispatch so hidden tools stay out of reach.
 *
 * @param definitions - Package tools in registration order.
 * @param host - Available capabilities and optional policy.
 * @returns {{ tools: T[]; excluded: ToolExclusion[] }} Tools to register and reasons for omissions.
 */
export function selectTools<T extends ToolDefinition>(
  definitions: readonly T[],
  host: ToolHost,
): { tools: T[]; excluded: ToolExclusion[] } {
  const tools: T[] = [];
  const excluded: ToolExclusion[] = [];
  for (const tool of definitions) {
    const reason = exclusion(tool, host);
    if (reason) excluded.push(reason);
    else tools.push(tool);
  }
  return { tools, excluded };
}
