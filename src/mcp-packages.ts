import { refuseStray, type McpToolOptions } from "./by-name.ts";
import type { EventDefinition } from "./events.ts";
import { ToolDefinitionError, type ToolDefinition } from "./index.ts";

/** Compose inside the request when a factory closes over private settings. */
export interface McpPackage extends McpToolOptions {
  readonly name: string;
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]);
  readonly events?: readonly EventDefinition[];
}

/** Ownership comes from registration, so a tool with no calls still has an owner. */
export interface McpCatalog {
  readonly tools: readonly ToolDefinition[];
  readonly events: readonly EventDefinition[];
  readonly prepareArguments: NonNullable<McpToolOptions["prepareArguments"]>;
  readonly toolOwners: ReadonlyMap<string, string>;
  readonly eventOwners: ReadonlyMap<string, string>;
}

function registry<Item extends { readonly name: string }>(kind: string) {
  const owners = new Map<string, string>();
  const items: Item[] = [];
  function add(owner: string, entries: readonly Item[]) {
    for (const entry of entries) {
      const previous = owners.get(entry.name);
      if (previous !== undefined) {
        throw new ToolDefinitionError(
          `Duplicate ${kind} name ${JSON.stringify(entry.name)} in ${JSON.stringify(previous)} and ${JSON.stringify(owner)}`,
        );
      }
      owners.set(entry.name, owner);
      items.push(entry);
    }
  }
  return { owners, items, add };
}

/**
 * Compose once per scope. Pass the tools and repairs to `createMcpServer` and the events to `createEventExtensions`.
 *
 * @param packages - Contributions in discovery order.
 * @returns {McpCatalog} The registered definitions, repairs and their owners.
 * @throws {ToolDefinitionError} For a blank package name, duplicate tool or event, or a repair outside its package.
 */
export function composeMcpPackages(packages: readonly McpPackage[]): McpCatalog {
  const tools = registry<ToolDefinition>("tool");
  const events = registry<EventDefinition>("event");
  const repairs: [string, (args: unknown) => unknown][] = [];
  for (const { name, tools: source = [], events: watches = [], prepareArguments } of packages) {
    if (!name?.trim()) throw new ToolDefinitionError("An MCP package needs a name");
    const definitions = typeof source === "function" ? source() : source;
    tools.add(name, definitions);
    events.add(name, watches);
    if (prepareArguments) {
      refuseStray(
        definitions.map((tool) => tool.name),
        `${JSON.stringify(name)} prepareArguments`,
        prepareArguments,
      );
      for (const entry of Object.entries(prepareArguments)) repairs.push(entry);
    }
  }
  return {
    tools: tools.items,
    events: events.items,
    prepareArguments: Object.fromEntries(repairs),
    toolOwners: tools.owners,
    eventOwners: events.owners,
  };
}
