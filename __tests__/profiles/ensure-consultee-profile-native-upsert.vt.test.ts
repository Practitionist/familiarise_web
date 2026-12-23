/**
 * @vitest-environment node
 */

/**
 * Two first bookings from one account race to create its learner profile.
 * The create must compile to one `INSERT ... ON CONFLICT ("userId")`, which
 * the loser joins, never a read-then-insert that the loser fails with P2002.
 * The real Prisma query compiler compiles the helper's own upsert arguments
 * against a driver adapter that records each SQL statement.
 */

import { expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  ColumnTypeEnum,
  type SqlDriverAdapterFactory,
  type SqlQuery,
  type SqlResultSet,
} from "@prisma/driver-adapter-utils";

import { learnerProfileUpsertArgs } from "@/lib/profiles/ensure-consultee-profile";

const statements: string[] = [];

function answer(sql: string): SqlResultSet {
  statements.push(sql.replace(/\s+/g, " "));
  // No profile yet: every read finds nothing; a write returns the new row.
  const writes = /^\s*(INSERT|UPDATE)/i.test(sql);
  return {
    columnNames: ["id"],
    columnTypes: [ColumnTypeEnum.Text],
    rows: writes ? [["lp-new"]] : [],
  };
}

const queryable = {
  provider: "postgres" as const,
  adapterName: "statement-recorder",
  queryRaw: async (q: SqlQuery) => answer(q.sql),
  executeRaw: async (q: SqlQuery) => {
    answer(q.sql);
    return 1;
  },
};

const adapter: SqlDriverAdapterFactory = {
  provider: "postgres" as const,
  adapterName: "statement-recorder",
  connect: async () => ({
    ...queryable,
    executeScript: async () => undefined,
    getConnectionInfo: () => ({
      schemaName: "public",
      supportsRelationJoins: true,
    }),
    startTransaction: async () => ({
      ...queryable,
      options: { usePhantomQuery: false },
      commit: async () => undefined,
      rollback: async () => undefined,
    }),
    dispose: async () => undefined,
  }),
};

it("creates the learner profile with one INSERT ... ON CONFLICT on userId", async () => {
  const db = new PrismaClient({ adapter });
  await db.learnerProfile.upsert(learnerProfileUpsertArgs("u-first"));
  const insert = statements.find((s) =>
    /INSERT INTO "public"\."LearnerProfile"/.test(s),
  );
  expect(insert).toMatch(/ON CONFLICT \("userId"\) DO UPDATE/);
  await db.$disconnect();
});
