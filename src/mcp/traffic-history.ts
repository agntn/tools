import type { McpTraffic } from "./traffic.ts";

interface Database {
  readonly run: (sql: string, params?: readonly (string | number)[]) => Promise<unknown>;
  readonly all: <T>(sql: string, params?: readonly (string | number)[]) => Promise<T[]>;
}

interface Page {
  readonly after?: number;
  readonly limit?: number;
}

/**
 * Store protocol frames separately from tool usage. A request and its reply aren't two calls.
 * On Workers, create one history per request. A stalled write blocks this instance's queue.
 *
 * @param database - D1 client shared by the hosts.
 * @param scope - Tenant or user ID from the host, never from client metadata.
 * @returns {object} A traffic observer, a flush barrier and a chronological page reader. Pass the last row's id as after.
 */
export function createMcpTrafficHistory(database: Database, scope: string) {
  if (!scope) throw new TypeError("MCP traffic history needs a scope");
  let ready = false;
  async function migrate() {
    if (ready) return;
    await database.run(`CREATE TABLE IF NOT EXISTS agntn_tools_mcp_traffic (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, frame TEXT NOT NULL
    )`);
    await database.run(`CREATE INDEX IF NOT EXISTS agntn_tools_mcp_traffic_scope
      ON agntn_tools_mcp_traffic (scope, id)`);
    ready = true;
  }

  let tail = Promise.resolve();
  let failure: { readonly error: unknown } | undefined;
  return {
    observe(event: McpTraffic) {
      const frame = JSON.stringify(event);
      const write = tail.then(async () => {
        await migrate();
        await database.run("INSERT INTO agntn_tools_mcp_traffic (scope, frame) VALUES (?, ?)", [
          scope,
          frame,
        ]);
      });
      tail = write.catch((error: unknown) => {
        failure ??= { error };
      });
      return write;
    },
    async flush() {
      await tail;
      if (failure) {
        const { error } = failure;
        failure = undefined;
        throw error;
      }
    },
    async list({ after = 0, limit = 100 }: Page = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        throw new RangeError("MCP traffic page size must be between 1 and 1000");
      }
      await migrate();
      const rows = await database.all<{ id: number; frame: string }>(
        "SELECT id, frame FROM agntn_tools_mcp_traffic WHERE scope = ? AND id > ? ORDER BY id LIMIT ?",
        [scope, after, limit],
      );
      return rows.map(({ id, frame }) => ({ id, ...(JSON.parse(frame) as McpTraffic) }));
    },
  };
}
