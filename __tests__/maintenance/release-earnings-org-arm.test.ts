/**
 * @vitest-environment node
 */

/**
 * #1471 — `scripts/earnings/release-earnings.ts` is the module every scheduled
 * entry point imports (the GitHub Actions job, the `/api/cleanup` twin, the
 * admin system-jobs runner), and until this change its queries touched only
 * `expertEarnings`. `OrganizationEarnings` rows therefore never left
 * PENDING, and `createOrgPayoutBatch` — which selects READY rows only — could
 * never pick up a host organisation's retained share through any scheduled
 * path.
 *
 * This pin drives the real query shape through an in-memory table so the CAS
 * predicate itself is exercised: a PENDING row past its hold is released, a
 * PENDING row still inside its hold is not.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  readJobCheckpoint: vi.fn(async () => null),
  withCronLock: vi.fn(
    (
      await vi.importActual<typeof import("../fixtures/lock-mocks")>(
        "../fixtures/lock-mocks",
      )
    ).runWithLease,
  ),
}));

interface OrgEarningRow {
  id: string;
  status: string;
  holdUntilAt: Date;
  orgSharePaise: number;
  organization: { name: string };
}

const ORG_ROWS: OrgEarningRow[] = [
  {
    id: "oe_past_hold",
    status: "PENDING",
    holdUntilAt: new Date("2026-06-01T00:00:00.000Z"),
    orgSharePaise: 80_000,
    organization: { name: "Host Org" },
  },
  {
    id: "oe_inside_hold",
    status: "PENDING",
    // Far enough out that the job's `new Date()` can never pass it.
    holdUntilAt: new Date("2099-01-01T00:00:00.000Z"),
    orgSharePaise: 90_000,
    organization: { name: "Host Org" },
  },
  {
    id: "oe_already_ready",
    status: "READY",
    holdUntilAt: new Date("2026-06-01T00:00:00.000Z"),
    orgSharePaise: 70_000,
    organization: { name: "Host Org" },
  },
];

const releasedIds: string[] = [];

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      aggregate: vi.fn().mockResolvedValue({ _count: 0, _sum: {} }),
    },
    organizationEarnings: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    // No class has an ended seat to date.
    appointment: { findMany: async () => [] },
    // No declared incident is waiting for its enumeration.
    platformIncident: { findMany: async () => [] },
    $transaction: vi.fn(),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  },
}));

import prisma from "@/lib/prisma";
import { releaseEarningsFromHold } from "@/scripts/earnings/release-earnings";

const mockedPrisma = prisma as unknown as {
  expertEarnings: { findMany: Mock; updateMany: Mock };
  organizationEarnings: { findMany: Mock; updateMany: Mock };
  $transaction: Mock;
};

describe("#1471 — release-earnings releases host-organization earnings", () => {
  afterEach(() => {
    // The expert arm is a stubbed empty table except where a case
    // installs its own; restore it whether or not that case passed.
    mockedPrisma.expertEarnings.findMany.mockResolvedValue([]);
    mockedPrisma.expertEarnings.updateMany.mockResolvedValue({ count: 0 });
  });

  beforeEach(() => {
    releasedIds.length = 0;
    mockedPrisma.$transaction.mockImplementation(async (fn: unknown) =>
      typeof fn === "function"
        ? (fn as (tx: typeof prisma) => Promise<unknown>)(prisma)
        : undefined,
    );

    // Apply the real predicate against the fixture table rather than trusting
    // a hand-written expectation of the `where` object.
    mockedPrisma.organizationEarnings.findMany.mockImplementation(
      async (args: { where: { status: string; holdUntilAt: { lte: Date } } }) =>
        ORG_ROWS.filter(
          (r) =>
            r.status === args.where.status &&
            r.holdUntilAt.getTime() <= args.where.holdUntilAt.lte.getTime(),
        ),
    );
    mockedPrisma.organizationEarnings.updateMany.mockImplementation(
      async (args: {
        where: { id: { in: string[] }; status: string };
        data: { status: string };
      }) => {
        const hit = ORG_ROWS.filter(
          (r) =>
            args.where.id.in.includes(r.id) && r.status === args.where.status,
        );
        releasedIds.push(...hit.map((r) => r.id));
        return { count: hit.length };
      },
    );
  });

  it("releases a PENDING row past its hold and leaves one inside its hold alone", async () => {
    const result = await releaseEarningsFromHold();

    expect(result.success).toBe(true);
    expect(result.organizationEarningsReleased).toBe(1);
    expect(releasedIds).toEqual(["oe_past_hold"]);
    // The expert count keeps its original meaning.
    expect(result.releasedCount).toBe(0);
  });

  it("re-states status: PENDING on the claim so a concurrent writer wins", async () => {
    await releaseEarningsFromHold();

    expect(mockedPrisma.organizationEarnings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "PENDING" }),
        data: { status: "READY" },
      }),
    );
  });

  it("never claims a null-hold row (#1766 — an undelivered mentorship tranche)", async () => {
    // `holdUntilAt <= now` is NULL-safe in SQL: a NULL never compares true. The
    // table stub applies the same three-valued rule so the pin fails the day
    // the predicate is rewritten in a way that matches an unstamped tranche.
    const expertRows = [
      {
        id: "ce_stamped_past",
        status: "PENDING",
        holdUntilAt: new Date("2026-06-01T00:00:00.000Z"),
        expertSharePaise: 40_000,
        expertProfile: { user: { name: "Asha", email: "a@x" } },
        payment: { id: "pay-1", amountPaise: 100_000 },
      },
      {
        id: "ce_unstamped_tranche",
        status: "PENDING",
        holdUntilAt: null,
        expertSharePaise: 40_000,
        expertProfile: { user: { name: "Asha", email: "a@x" } },
        payment: { id: "pay-1", amountPaise: 100_000 },
      },
    ];
    const claimed: string[] = [];
    const expertMocks = mockedPrisma.expertEarnings;
    expertMocks.findMany.mockImplementation(
      async (args: { where: { status: string; holdUntilAt: { lte: Date } } }) =>
        expertRows.filter(
          (r) =>
            r.status === args.where.status &&
            r.holdUntilAt !== null &&
            r.holdUntilAt.getTime() <= args.where.holdUntilAt.lte.getTime(),
        ),
    );
    expertMocks.updateMany.mockImplementation(
      async (args: { where: { id: { in: string[] } } }) => {
        claimed.push(...args.where.id.in);
        return { count: args.where.id.in.length };
      },
    );

    const result = await releaseEarningsFromHold();

    expect(result.releasedCount).toBe(1);
    expect(claimed).toEqual(["ce_stamped_past"]);
  });

  it("applies the ticker limit to the organization arm as its own budget", async () => {
    await releaseEarningsFromHold({ limit: 25 });

    expect(mockedPrisma.organizationEarnings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 25, orderBy: { holdUntilAt: "asc" } }),
    );
  });
});
