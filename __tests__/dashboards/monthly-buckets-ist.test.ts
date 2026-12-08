/**
 * @jest-environment node
 */

/**
 * Monthly earnings and org spend buckets are IST calendar months: a row from
 * 00:30 IST on 1 December is December's, though it is still 30 November in UTC.
 * Run under TZ=UTC as CI does; a server-local month only passes in IST.
 */
jest.mock("server-only", () => ({}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { consultantEarnings: { findMany: jest.fn() } },
}));

import prisma from "@/lib/prisma";
import { getConsultantMonthlyEarnings } from "@/lib/data/consultant-earnings-analytics";
import { istMonthKeys } from "@/lib/compliance/ist-period";

const findMany = prisma.consultantEarnings.findMany as jest.Mock;
const AT_0130_IST_DEC_1 = new Date("2026-11-30T20:00:00.000Z");

afterEach(() => jest.useRealTimers());

it("names the last IST months, oldest first", () => {
  expect(istMonthKeys(AT_0130_IST_DEC_1, 3)).toEqual([
    "2026-10",
    "2026-11",
    "2026-12",
  ]);
  expect(istMonthKeys(new Date("2027-01-15T00:00:00.000Z"), 2)).toEqual([
    "2026-12",
    "2027-01",
  ]);
});

it("buckets consultant earnings by IST month from 00:00 IST on the first month's 1st", async () => {
  jest.useFakeTimers({ now: AT_0130_IST_DEC_1 });
  findMany.mockResolvedValue([
    {
      createdAt: new Date("2026-11-30T19:00:00.000Z"),
      consultantSharePaise: 500,
    },
  ]);

  const months = await getConsultantMonthlyEarnings("cp-1", 2);

  expect(findMany.mock.calls[0][0].where.createdAt).toEqual({
    gte: new Date("2026-10-31T18:30:00.000Z"),
  });
  expect(months).toEqual([
    { month: "2026-11", totalPaise: 0, count: 0 },
    { month: "2026-12", totalPaise: 500, count: 1 },
  ]);
});

describe("org analytics", () => {
  const utilization = {
    createdAt: new Date("2026-11-30T19:00:00.000Z"),
    engagementsConsumed: 1,
    priceAtBookingPaise: 1_000,
    wasOverage: false,
    overageEvents: [],
    programAssignment: { membershipId: "m-1", programId: "p-1" },
  };
  const model = (name: string) => ({
    findUnique: jest.fn(async () =>
      name === "organization"
        ? {
            status: "ACTIVE",
            canSponsor: true,
            canHost: false,
            billingAccount: null,
          }
        : null,
    ),
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () =>
      name === "bookingUtilization" ? [utilization] : [],
    ),
    groupBy: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    aggregate: jest.fn(async () => ({ _sum: {}, _count: { _all: 0 } })),
  });

  it("buckets utilisation by IST month from 00:00 IST on the first month's 1st", async () => {
    const models = new Map<string, ReturnType<typeof model>>();
    const db = new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (!models.has(name)) models.set(name, model(name));
          return models.get(name);
        },
      },
    );
    jest.useFakeTimers({ now: AT_0130_IST_DEC_1 });
    jest.resetModules();
    jest.doMock("../../lib/prisma", () => ({ __esModule: true, default: db }));
    jest.doMock("../../lib/enterprise/org-activation-signals", () => ({
      resolveActivationSignals: jest.fn(async () => ({})),
    }));
    const { getOrgAnalytics } = await import("@/lib/data/org-analytics");

    const analytics = await getOrgAnalytics("org-1");

    const where = models.get("bookingUtilization")!.findMany.mock
      .calls[0] as unknown as [{ where: { createdAt: unknown } }];
    expect(where[0].where.createdAt).toEqual({
      gte: new Date("2026-06-30T18:30:00.000Z"),
    });
    expect(analytics!.monthlySeries.at(-1)).toMatchObject({
      month: "2026-12",
      spendPaise: 1_000,
    });
  });
});
