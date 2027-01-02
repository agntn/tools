import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { createD1 } from "@agntn/databases/d1/binding";

export function sqlite(connection: Pick<DatabaseSync, "prepare">) {
  const binding = {
    prepare(sql: string) {
      const statement = connection.prepare(sql);
      let params: readonly SQLInputValue[] = [];
      return {
        bind(...values: readonly SQLInputValue[]) {
          params = values;
          return this;
        },
        all<T>() {
          return Promise.resolve({ results: statement.all(...params) as T[] });
        },
        first<T>() {
          return Promise.resolve((statement.get(...params) as T | undefined) ?? null);
        },
        run() {
          const { changes } = statement.run(...params);
          return Promise.resolve({ meta: { changes: Number(changes) } });
        },
      };
    },
  };
  return createD1(binding);
}
