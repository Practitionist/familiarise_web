/** Counts the statements a database-tier run sends, for suites that pin a door's statement count. */
import { Client } from "pg";

/** Statements sent to Postgres while `run` runs. */
export async function statementsOf(
  run: () => Promise<unknown>,
): Promise<number> {
  const query = Client.prototype.query;
  let count = 0;
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function counted(this: unknown, ...args: unknown[]) {
      count += 1;
      return Reflect.apply(query, this, args);
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(Client.prototype, "query", {
      configurable: true,
      writable: true,
      value: query,
    });
  }
  return count;
}
