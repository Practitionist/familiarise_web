/**
 * @vitest-environment node
 */

// Invariant: the checkout preview names the refusal checkout itself would give an
// organisation payer (no covering programme, or org billing without GST registration).

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    billingAccount: { findUnique: vi.fn() },
    programAssignment: {
      findFirst: vi.fn(),
      // No place of theirs starts later.
      findMany: vi.fn(async () => []),
    },
    organization: { findUnique: vi.fn() },
    orgMembership: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return { session: { user: { id: "u_1" } }, member: { id: "m_1" } };
  }),
}));
// The price is pinned on Postgres, against what checkout charges.
vi.mock("@/lib/payments/checkout/org-quote", () => ({
  quoteOrgBooking: vi.fn(async function () {
    return { bookingPricePaise: 59_000, engagementsConsumed: 1 };
  }),
}));
vi.mock("@/lib/payments/billing/overage-preview", () => ({
  previewOverageForBooking: vi.fn(async function () {
    return {
      applicable: false,
      programName: null,
      overageBehavior: null,
      coveredPaise: 0,
      marginalPaise: 0,
      surchargePaise: 0,
      willExceedCap: false,
      willBlock: false,
      chargeTo: null,
      sessionsFit: null,
      reason: "no org-covered allocation",
    };
  }),
}));
vi.mock("@/lib/pdf/supplier", () => ({
  isPlatformGstRegistered: vi.fn(() => true),
}));
vi.mock("@/lib/compliance/dpdp", () => ({
  checkConsent: vi.fn(async () => true),
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import { GET } from "@/app/api/organizations/[orgId]/checkout/overage-preview/route";
import { DISPUTE_PAUSE_REFUSAL } from "@/lib/payments/wallet-dispute";
import { resolveOrgFunding } from "@/lib/payments/checkout/org-funding";
import { CheckoutPreviewResponseSchema } from "@/schemas/organizations";
import type { CheckoutRequest } from "@/schemas/checkout";

const db = vi.mocked(prisma, { deep: true });

async function preview() {
  const res = await GET(
    new NextRequest(
      "http://localhost/api/organizations/org_1/checkout/overage-preview?planType=WEBINAR&planId=wp_1",
    ),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );
  expect(res.status).toBe(200);
  return CheckoutPreviewResponseSchema.parse(await res.json());
}

beforeEach(() => {
  vi.clearAllMocks();
  db.billingAccount.findUnique.mockResolvedValue({
    fundingSource: "WALLET",
  } as never);
  db.programAssignment.findFirst.mockResolvedValue(null);
  vi.mocked(isPlatformGstRegistered, { deep: true }).mockReturnValue(true);
});

describe("checkout preview fundingRefusal", () => {
  it("names the refusal checkout gives a wallet organisation with no programme covering the plan", async () => {
    db.organization.findUnique.mockResolvedValue({
      id: "org_1",
      status: "ACTIVE",
      canSponsor: true,
      billingAccount: {
        id: "ba_1",
        fundingSource: "WALLET",
        creditLimitPaise: null,
        walletBalancePaise: 100_000,
      },
      paymentDisputes: [],
      invoices: [],
    } as never);
    db.orgMembership.findUnique.mockResolvedValue({
      id: "m_1",
      persona: "LEARNER",
      status: "ACTIVE",
    } as never);

    const { fundingRefusal } = await preview();

    const checkout = resolveOrgFunding(
      { organizationId: "org_1" } as CheckoutRequest,
      "u_1",
      "WEBINAR",
    );
    await expect(checkout).rejects.toMatchObject({
      code: "PROGRAM_ASSIGNMENT_INACTIVE",
      message: fundingRefusal?.message,
    });
    expect(fundingRefusal?.code).toBe("PROGRAM_ASSIGNMENT_INACTIVE");
    expect(fundingRefusal?.message).toBe(
      "No active program assignment covers this booking. Ask your organisation admin to assign you to a Program that covers webinar bookings.",
    );
  });

  /** An organisation whose bank has decided a dispute and not said how much it took. */
  const awaitingItsBank = {
    id: "org_1",
    status: "ACTIVE",
    canSponsor: true,
    billingAccount: {
      id: "ba_1",
      fundingSource: "WALLET",
      creditLimitPaise: null,
      walletBalancePaise: 100_000,
    },
    paymentDisputes: [{ deductedAmountPaise: null }],
    invoices: [],
  };

  it.each([
    [
      "refuses a member while a lost dispute pauses the organisation's bookings",
      { id: "m_1", persona: "LEARNER", status: "ACTIVE" },
      { code: "ORG_NOT_OPERATIONAL", message: DISPUTE_PAUSE_REFUSAL },
    ],
    [
      "tells someone outside the organisation only that they are not in it",
      null,
      { code: "ORG_MEMBERSHIP_REQUIRED" },
    ],
  ])("%s", async (_name, membership, refusal) => {
    db.organization.findUnique.mockResolvedValue(awaitingItsBank as never);
    db.orgMembership.findUnique.mockResolvedValue(membership as never);

    await expect(
      resolveOrgFunding(
        { organizationId: "org_1" } as CheckoutRequest,
        "u_1",
        "WEBINAR",
      ),
    ).rejects.toMatchObject({ httpStatus: 403, ...refusal });
  });

  it("names the GST refusal when the programme covers the plan but org billing is unavailable", async () => {
    db.programAssignment.findFirst.mockResolvedValue({
      id: "pa_1",
      programId: "p_1",
    } as never);
    vi.mocked(isPlatformGstRegistered, { deep: true }).mockReturnValue(false);
    delete process.env.PLATFORM_GSTIN;

    const { fundingRefusal } = await preview();

    expect(fundingRefusal).toEqual({
      code: "GST_REGISTRATION_REQUIRED",
      message:
        "Booking on your organisation's account isn't available yet. You can still pay yourself.",
    });
  });

  it("answers null when a covering programme exists and org billing is available", async () => {
    db.programAssignment.findFirst.mockResolvedValue({
      id: "pa_1",
      programId: "p_1",
    } as never);

    expect((await preview()).fundingRefusal).toBeNull();
  });

  it("answers null for a PERSONAL organisation without reading assignments", async () => {
    db.billingAccount.findUnique.mockResolvedValue({
      fundingSource: "PERSONAL",
    } as never);

    expect((await preview()).fundingRefusal).toBeNull();
    expect(db.programAssignment.findFirst).not.toHaveBeenCalled();
  });
});
