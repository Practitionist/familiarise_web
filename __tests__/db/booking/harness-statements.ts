/** Counts the statements a database-tier run sends, for suites that pin a door's statement count. */
import { Client } from "pg";

const sqlOf = (query: unknown): string => {
  if (typeof query === "string") return query;
  return typeof query === "object" &&
    query !== null &&
    "text" in query &&
    typeof query.text === "string"
    ? query.text
    : "";
};

/** Calls `observe` with the connection and SQL of each statement sent while `run` runs. */
async function observing(
  run: () => Promise<unknown>,
  observe: (client: object, sql: string) => void,
): Promise<void> {
  const query = Client.prototype.query;
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function counted(this: object, ...args: unknown[]) {
      observe(this, sqlOf(args[0]));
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
}

/** Statements sent to Postgres while `run` runs. */
export async function statementsOf(
  run: () => Promise<unknown>,
): Promise<number> {
  let count = 0;
  await observing(run, () => {
    count += 1;
  });
  return count;
}

/** Statements in the largest transaction `run` ended, from its BEGIN to its COMMIT or ROLLBACK. */
export async function largestTransactionOf(
  run: () => Promise<unknown>,
): Promise<number> {
  const open = new Map<object, number>();
  let largest = 0;
  await observing(run, (client, sql) => {
    const verb = sql.trim().toUpperCase();
    const sent = open.get(client);
    if (verb === "BEGIN") {
      open.set(client, 1);
    } else if (verb === "COMMIT" || verb === "ROLLBACK") {
      if (sent !== undefined) largest = Math.max(largest, sent + 1);
      open.delete(client);
    } else if (sent !== undefined) {
      open.set(client, sent + 1);
    }
  });
  return largest;
}

/** The SQL of every transaction `run` ended, each in the order it was sent. */
export async function transactionsOf(
  run: () => Promise<unknown>,
): Promise<string[][]> {
  const open = new Map<object, string[]>();
  const ended: string[][] = [];
  await observing(run, (client, sql) => {
    const verb = sql.trim().toUpperCase();
    const sent = open.get(client);
    if (verb === "BEGIN") {
      open.set(client, []);
    } else if (verb === "COMMIT" || verb === "ROLLBACK") {
      if (sent !== undefined) ended.push(sent);
      open.delete(client);
    } else {
      sent?.push(sql);
    }
  });
  return ended;
}
