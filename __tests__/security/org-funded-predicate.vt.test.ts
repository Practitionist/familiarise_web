/**
 * @vitest-environment node
 */

/**
 * "Did the ORG pay for this?" has one answer, and two surfaces were answering
 * it differently.
 *
 * `sponsoredSeatsWhere` (lib/data/org-sponsored-seats.ts) requires a Payment
 * with a leg on one of the three org rails; the org appointments list keyed on
 * `Appointment.organizationId` alone. That column is a TAG — checkout stamps it
 * for a `fundingSource: PERSONAL` booking too, where the member's own card paid
 * — so the list published the amount of a member's personal purchase to every
 * MANAGER+ in the org, and act-for-org let the org's OWNER cancel it (refunding
 * the member's card).
 *
 * Both read the one leg tuple in `lib/payments/org-funded.ts`; this file pins
 * the list's WHERE clause to the predicate.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findFirst: vi.fn() },
    orgMembership: { findUnique: vi.fn() },
  },
}));

import prisma from "../../lib/prisma";
import {
  isOrgFundedLegs,
  ORG_FUNDED_LEG_SOURCES,
} from "../../lib/payments/org-funded";
import {
  isActForOrgBooking,
  isOrgFundedByOrg,
} from "../../lib/booking/org-actor";
import { buildWhere } from "../../lib/api/scope/list-appointments";

const m = prisma as unknown as {
  payment: { findFirst: Mock };
};

function listWhereClause(): unknown {
  return buildWhere({ scope: { kind: "org", orgId: "org-1" }, userId: "u1" });
}

describe("the org-funded leg tuple", () => {
  it("is the same three legs isOrgFundedLegs accepts", () => {
    for (const source of ORG_FUNDED_LEG_SOURCES) {
      expect(isOrgFundedLegs([{ source }])).toBe(true);
    }
    // A card or credit leg is the member's own, and a payment with no legs is not org funded.
    for (const source of [
      "CARD",
      "REFERRAL_CREDIT",
      "OVERAGE_INVOICE_ACCRUAL",
    ]) {
      expect(isOrgFundedLegs([{ source }])).toBe(false);
    }
    expect(isOrgFundedLegs([])).toBe(false);
    expect(isOrgFundedLegs(null)).toBe(false);
  });

  it("the list's WHERE clause is built from exactly those three", () => {
    const where = listWhereClause() as { OR: unknown[] };
    expect(where.OR[0]).toMatchObject({
      OR: expect.arrayContaining([
        {
          payments: {
            some: {
              organizationId: "org-1",
              legs: { some: { source: { in: [...ORG_FUNDED_LEG_SOURCES] } } },
            },
          },
        },
      ]),
    });
  });
});

describe("isOrgFundedByOrg — the act-for-org gate", () => {
  const TARGET = {
    organizationId: "org-1",
    consultationId: "cons-1",
    mentorshipId: null,
  };

  beforeEach(() => {
    m.payment.findFirst.mockReset();
  });

  it("accepts each org rail and refuses a member's own card", async () => {
    for (const source of ORG_FUNDED_LEG_SOURCES) {
      m.payment.findFirst.mockResolvedValue({ legs: [{ source }] });
      await expect(isOrgFundedByOrg(TARGET, "org-1")).resolves.toBe(true);
    }
    m.payment.findFirst.mockResolvedValue({ legs: [{ source: "CARD" }] });
    await expect(isOrgFundedByOrg(TARGET, "org-1")).resolves.toBe(false);
  });

  it("refuses when the booking has no org payment at all", async () => {
    m.payment.findFirst.mockResolvedValue(null);
    await expect(isOrgFundedByOrg(TARGET, "org-1")).resolves.toBe(false);
  });

  it("reads the booking's own payment, scoped to the acting org", async () => {
    // The query is the gate: pinned to the appointment (so a payment for a
    // different booking can never stand in) and to the org (so org B cannot
    // fund org A's booking by pointing its wallet at it).
    //
    // `objectContaining` on the pair, with the status and retirement filters
    // asserted in their own right below — the previous exact-`toEqual` on the
    // whole `where` meant any added filter failed here, which is how a gate
    // that had to name `paymentStatus` and `deletedAt` came to name neither.
    m.payment.findFirst.mockResolvedValue({ legs: [{ source: "WALLET" }] });
    await isOrgFundedByOrg(TARGET, "org-1");

    expect(m.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointment: { consultationId: "cons-1" },
          organizationId: "org-1",
        }),
        select: { legs: { select: { source: true } } },
      }),
    );
  });

  it("counts the org's money as paid on SUCCEEDED and PENDING, and only those", async () => {
    // The union is the whole argument: an org rail is SUCCEEDED at creation with
    // no gateway phase, so PENDING is unreachable today and admitting it changes
    // nothing. It is admitted anyway so that the day an org rail gains a
    // two-phase settle, the org has not silently lost authority over its own
    // booking at a gate whose code did not change.
    //
    // FAILED/EXPIRED is the exclusion that matters: the org's money demonstrably
    // did not pay, so admitting it would let an org owner cancel a booking and
    // push the refund onto the member's card.
    m.payment.findFirst.mockResolvedValue({ legs: [{ source: "WALLET" }] });
    await isOrgFundedByOrg(TARGET, "org-1");

    const { where } = m.payment.findFirst.mock.calls[0]![0] as {
      where: { paymentStatus: { in: string[] }; deletedAt: string | null };
    };
    expect(where.paymentStatus).toEqual({ in: ["SUCCEEDED", "PENDING"] });
    // Retired rows are not live funding records — the house clause, and the one
    // thing this gate must never be the last word on.
    expect(where.deletedAt).toBeNull();
  });

  it("uses the subscription key for a subscription booking", async () => {
    m.payment.findFirst.mockResolvedValue({
      legs: [{ source: "INVOICE_ACCRUAL" }],
    });
    await isOrgFundedByOrg(
      {
        organizationId: "org-1",
        consultationId: null,
        mentorshipId: "subs-1",
      },
      "org-1",
    );
    expect(m.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointment: { mentorshipId: "subs-1" },
        }),
      }),
    );
  });
});

describe("isActForOrgBooking stays a shape test, not a funding test", () => {
  it("a tagged-but-personal 1:1 booking is still shape-valid", () => {
    // The tag alone cannot distinguish the two, which is exactly why the
    // funding gate sits on top of it rather than inside it.
    expect(
      isActForOrgBooking({
        organizationId: "org-1",
        consultationId: "cons-1",
        mentorshipId: null,
      }),
    ).toBe(true);
  });
});
