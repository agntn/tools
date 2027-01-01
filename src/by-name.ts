/** Adapter options keyed by tool name. MCP and Pi both read them. */

import { ToolDefinitionError } from "./index.ts";

/** Argument repairs shared by MCP hosts. */
export interface McpToolOptions {
  /** Runs before validation. A name outside the tool list throws at registration. */
  readonly prepareArguments?: Readonly<Record<string, (args: unknown) => unknown>>;
}

/**
 * Throws when an option names an unregistered tool, since a typo would drop its entry silently.
 *
 * @param names - Names of the registered tools.
 * @param option - Option name, for the message.
 * @param entries - Option keyed by tool name.
 * @throws {ToolDefinitionError} On the first name off the tool list.
 */
export function refuseStray(
  names: readonly string[],
  option: string,
  entries: Readonly<Record<string, unknown>> | undefined,
): void {
  const stray = Object.keys(entries ?? {}).find((name) => !names.includes(name));
  if (stray === undefined) return;
  throw new ToolDefinitionError(
    `${option} names ${JSON.stringify(stray)}, which isn't in the tool list`,
  );
}

/**
 * Own entry of a by-name option, so a tool named `constructor` doesn't reach the prototype.
 *
 * @param entries - Option keyed by tool name.
 * @param name - Tool name.
 * @returns {T | undefined} The entry, if the option has one for this tool.
 */
export function byName<T>(
  entries: Readonly<Record<string, T>> | undefined,
  name: string,
): T | undefined {
  return entries && Object.hasOwn(entries, name) ? entries[name] : undefined;
}
