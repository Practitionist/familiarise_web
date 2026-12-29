/**
 * Shared double for the earnings-release suites: a lock that just runs, a
 * Prisma client of two in-memory earnings tables and the declared incidents
 * the release reads, and the seed of one expert row and one organisation
 * row over a payment.
 */

import { vi } from "vitest";
import { memTable, type Row } from "./mem-db";

export const PAST = new Date("2026-06-01T00:00:00.000Z");

export type EarningsTable = ReturnType<typeof memTable>;

export function cronLockModule() {
  return {
    __esModule: true,
    // No earlier run left a place to resume from.
    readJobCheckpoint: vi.fn(async () => null),
    withCronLock: vi.fn(
      async (
        _key: string,
        _opts: unknown,
        fn: (lease: { signal: AbortSignal }) => Promise<unknown>,
      ) => fn({ signal: new AbortController().signal }),
    ),
  };
}

export function earningsPrismaModule() {
  const client = {
    expertEarnings: memTable([], "ce"),
    organizationEarnings: memTable([], "oe"),
    platformIncident: memTable([], "inc"),
    // The classes whose ended seats a run dates.
    appointment: memTable([], "apt"),
  };
  return {
    __esModule: true,
    default: {
      ...client,
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(client)),
      $disconnect: vi.fn(),
    },
  };
}

export function seedEarnings(
  tables: {
    expertEarnings: EarningsTable;
    organizationEarnings: EarningsTable;
  },
  status: "PENDING" | "PENDING_TRUST",
  payment: Row,
) {
  const { expertEarnings, organizationEarnings } = tables;
  expertEarnings.rows.splice(0, expertEarnings.rows.length, {
    id: "ce_1",
    status,
    holdUntilAt: PAST,
    expertSharePaise: 80_000,
    expertProfile: { user: { name: "C", email: "c@x" } },
    payment,
  });
  organizationEarnings.rows.splice(0, organizationEarnings.rows.length, {
    id: "oe_1",
    status,
    holdUntilAt: PAST,
    orgSharePaise: 10_000,
    organization: { name: "Host org" },
    payment,
  });
}
