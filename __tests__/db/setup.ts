/**
 * Database-tier setup: re-checks the target per suite, then stubs the edges
 * that would leave the machine. Outbox and email staging stay real (rows only).
 */
import { Client } from "pg";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

assertDisposableDatabase();

// pg 8 only warns when a query joins a connection's waiting queue and pg 9 refuses it; the support suites fail on it.
if (
  /[\\/]__tests__[\\/]db[\\/]support[\\/]/.test(
    expect.getState().testPath ?? "",
  )
) {
  type QueuedClient = { _queryQueue?: unknown[]; pipeline?: boolean };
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
}

jest.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: jest.fn(async () => undefined),
  restoreSessionCredits: jest.fn(async () => undefined),
}));

jest.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: jest.fn(() => {
    throw new Error("Storage is stubbed in the database tier");
  }),
  ensureBucketExists: jest.fn(async () => true),
  removeObjects: jest.fn(async () => true),
}));

afterAll(async () => {
  await prisma.$disconnect();
});
