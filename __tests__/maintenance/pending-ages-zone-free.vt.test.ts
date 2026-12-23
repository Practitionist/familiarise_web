/** @vitest-environment node */

/**
 * The gauge statement binds no `Date` (the adapter sends one without its offset,
 * read in the session's zone) and converts no column through a zone, so it reads
 * the same instants on a plain or a timestamptz column and on any session zone.
 * The database tier proves the values: `__tests__/db/cron/pending-ages-session-zone.db.test.ts`.
 */
import { expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

vi.mock(
  "@/lib/cron/scheduling-ages",
  async () =>
    await vi.importActual<typeof import("../fixtures/scheduling-ages-idle.vt")>(
      "../fixtures/scheduling-ages-idle.vt",
    ),
);

import { readPendingAges } from "@/lib/cron/pending-ages";

const GAUGES = {
  refundsOwed: 0,
  payoutsStuck: 0,
  dunningNotices: 0,
  disputesDue: 0,
  webhookEvents: 0,
  emailRetries: 0,
  notificationRetries: 0,
  chatMarks: 0,
  chatDirty: 0,
};

it("binds the clock as epoch seconds and reads no column through a time zone", async () => {
  const queryRaw = vi.fn(async (_sql: Prisma.Sql) => [GAUGES]);
  const tx = {
    $queryRaw: queryRaw,
    payment: { findFirst: vi.fn(async () => null) },
  };
  const now = new Date("2026-12-08T10:00:00.000Z");

  await readPendingAges(tx as never, now);

  const statement = queryRaw.mock.calls[0][0];
  expect(statement.values.filter((v) => v instanceof Date)).toEqual([]);
  expect(statement.sql).not.toMatch(/AT TIME ZONE/i);
  expect(statement.values).toContain(now.getTime() / 1000);
});
