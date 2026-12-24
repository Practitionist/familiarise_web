/** Fails a suite's test when a query joins a pg connection's waiting queue: pg 8 warns there and pg 9 refuses. */
import { afterAll, afterEach } from "vitest";
import { Client } from "pg";

type QueuedClient = { _queryQueue?: unknown[]; pipeline?: boolean };

/** Call at a suite's top level; the booking and payment suites still queue relation loads and do not call it yet. */
export function failOnQueuedPgQueries(): void {
  const pgQuery = Client.prototype.query;
  const queuedSql: string[] = [];
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function query(this: QueuedClient, ...args: unknown[]) {
      if ((this._queryQueue?.length ?? 0) > 0 && !this.pipeline) {
        // The async stack ends inside Prisma, so the statement is what names the read.
        const [sql] = args;
        queuedSql.push(
          (typeof sql === "string" ? sql : JSON.stringify(sql)).slice(0, 240),
        );
      }
      return Reflect.apply(pgQuery, this, args);
    },
  });

  afterEach(() => {
    const statements = queuedSql.splice(0);
    if (statements.length > 0) {
      throw new Error(
        `${statements.length} query(ies) were sent to a pg connection that already had one waiting:\n${statements.join("\n")}`,
      );
    }
  });

  afterAll(() => {
    Object.defineProperty(Client.prototype, "query", {
      configurable: true,
      writable: true,
      value: pgQuery,
    });
  });
}
