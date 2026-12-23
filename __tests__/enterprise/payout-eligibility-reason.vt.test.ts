/**
 * @vitest-environment node
 */

/**
 * #1675 PR-Y2 — one derivation of "what is still missing before you can be
 * paid". Y2-0: the requirements table over none / PAN-only / account-unverified
 * / all-set. Y2-1: `checkPayoutEligibility` names the first failing gate in
 * batch order, and null when eligible.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: { aggregate: vi.fn() },
    payoutAccount: { findFirst: vi.fn() },
    expertTaxInfo: { findUnique: vi.fn() },
  },
}));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
  isMockRedis: vi.fn().mockReturnValue(false),
  checkRedisHealth: vi.fn(),
  isRedisCircuitOpen: vi.fn().mockReturnValue(false),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: vi.fn(),
  getFYDateRange: vi.fn(),
  getIndianFinancialYear: vi.fn(),
  recordTDSDeduction: vi.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  outstandingClawbackPaise: vi.fn().mockResolvedValue(0),
}));

import prisma from "@/lib/prisma";
import {
  payoutEligibilityReason,
  payoutRequirements,
  type PayoutRequirementsInput,
} from "@/lib/payments/payouts/payout-requirements";
import { checkPayoutEligibility } from "@/lib/payments/payouts/payout-service";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";

const base: PayoutRequirementsInput = {
  expertProfileId: "cp-1",
  taxInfo: null,
  defaultAccount: null,
  earningsCount: 1,
  isIndianResident: true,
  livePayoutsEnabled: true,
};
const codes = (r: { code: string }[]) => r.map((x) => x.code);

describe("Y2-0 payoutRequirements", () => {
  it.each([
    ["none", {}, ["PAYOUT_ACCOUNT", "PAN", "TAX_ENTITY_TYPE"], ["GSTIN"], true],
    [
      "PAN only",
      { defaultAccount: { isVerified: true, nameCheck: "MATCHED" } },
      ["PAN", "TAX_ENTITY_TYPE"],
      ["GSTIN"],
      false,
    ],
    [
      "account unverified",
      {
        defaultAccount: { isVerified: false, nameCheck: null },
        taxInfo: {
          panLast4: "234F",
          panHolderName: "Asha Rao",
          gstin: null,
          taxEntityType: "INDIVIDUAL",
        },
      },
      ["ACCOUNT_VERIFICATION"],
      ["GSTIN"],
      true,
    ],
    ...(
      [
        ["AWAITING_PAN_NAME", "PAN_CONFIRMATION"],
        ["NEEDS_REVIEW", "ACCOUNT_NAME_REVIEW"],
        ["REFUSED", "ACCOUNT_NAME_MISMATCH"],
      ] as const
    ).map(
      ([nameCheck, code]) =>
        [
          `account name ${nameCheck}`,
          {
            defaultAccount: { isVerified: false, nameCheck },
            taxInfo: {
              panLast4: "234F",
              panHolderName: "Asha Rao",
              gstin: null,
              taxEntityType: "INDIVIDUAL",
            },
          },
          [code],
          ["GSTIN"],
          true,
        ] as const,
    ),
    [
      "PAN without the name on it, account waiting for it",
      {
        defaultAccount: { isVerified: false, nameCheck: "AWAITING_PAN_NAME" },
        taxInfo: {
          panLast4: "234F",
          panHolderName: null,
          gstin: null,
          taxEntityType: "INDIVIDUAL",
        },
      },
      ["PAN_NAME"],
      ["GSTIN"],
      true,
    ],
    [
      "all set",
      {
        defaultAccount: { isVerified: true, nameCheck: "MATCHED" },
        taxInfo: {
          panLast4: "234F",
          panHolderName: "Asha Rao",
          gstin: "27AAAAA0000A1Z5",
          taxEntityType: "INDIVIDUAL",
        },
      },
      [],
      [],
      false,
    ],
  ] as const)(
    "%s",
    (_name, overrides, currentlyDue, eventuallyDue, blocked) => {
      const out = payoutRequirements({ ...base, ...overrides });
      expect(codes(out.currentlyDue)).toEqual(currentlyDue);
      expect(codes(out.eventuallyDue)).toEqual(eventuallyDue);
      expect(out.blocked).toBe(blocked);
    },
  );

  it("nothing is due NOW before the first earning, and every href lands on the settings route", () => {
    const out = payoutRequirements({ ...base, earningsCount: 0 });
    expect(out.currentlyDue).toEqual([]);
    expect(codes(out.eventuallyDue)).toEqual([
      "PAYOUT_ACCOUNT",
      "PAN",
      "TAX_ENTITY_TYPE",
      "GSTIN",
    ]);
    for (const r of out.eventuallyDue) {
      expect(r.href).toMatch(
        /^\/dashboard\/consultant\/cp-1\/settings\/get-paid#/,
      );
    }
  });
});

describe("Y2-1 payoutEligibilityReason", () => {
  const eligible = {
    livePayoutsEnabled: true,
    isIndianResident: true,
    defaultAccount: { isVerified: true, nameCheck: "MATCHED" as const },
    readyAmount: 60_000,
    minimumAmount: 50_000,
  };
  it.each([
    ["LIVE_PAYOUTS_OFF", { livePayoutsEnabled: false }],
    ["NON_INDIA", { isIndianResident: false }],
    ["NO_ACCOUNT", { defaultAccount: null }],
    ["UNVERIFIED", { defaultAccount: { isVerified: false, nameCheck: null } }],
    [
      "PAN_NOT_CONFIRMED",
      { defaultAccount: { isVerified: false, nameCheck: "AWAITING_PAN_NAME" } },
    ],
    [
      "NAME_UNDER_REVIEW",
      { defaultAccount: { isVerified: false, nameCheck: "NEEDS_REVIEW" } },
    ],
    [
      "NAME_MISMATCH",
      { defaultAccount: { isVerified: false, nameCheck: "REFUSED" } },
    ],
    ["BELOW_MINIMUM", { readyAmount: 100 }],
  ] as const)("%s", (reason, overrides) => {
    expect(payoutEligibilityReason({ ...eligible, ...overrides })).toBe(reason);
  });

  it("the flag outranks residency, which outranks the account", () => {
    expect(
      payoutEligibilityReason({
        ...eligible,
        livePayoutsEnabled: false,
        isIndianResident: false,
        defaultAccount: null,
      }),
    ).toBe("LIVE_PAYOUTS_OFF");
  });

  it("checkPayoutEligibility relays the reason and null when eligible", async () => {
    const aggregate = prisma.expertEarnings.aggregate as Mock;
    const findFirst = prisma.payoutAccount.findFirst as Mock;
    const findUnique = prisma.expertTaxInfo.findUnique as Mock;
    aggregate.mockResolvedValue({
      _sum: {
        expertSharePaise: BigInt(PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT),
        refundedSharePaise: BigInt(0),
      },
    });
    findUnique.mockResolvedValue({ isIndianResident: true });

    findFirst.mockResolvedValue({
      id: "pa-1",
      provider: "RAZORPAY",
      isVerified: false,
    });
    const unverified = await checkPayoutEligibility("cp-1");
    expect(unverified).toMatchObject({
      isEligible: false,
      hasPayoutAccount: false,
      reason: "UNVERIFIED",
    });

    findFirst.mockResolvedValue({
      id: "pa-1",
      provider: "RAZORPAY",
      isVerified: true,
    });
    const ok = await checkPayoutEligibility("cp-1");
    expect(ok).toMatchObject({
      isEligible: true,
      hasPayoutAccount: true,
      defaultAccountId: "pa-1",
      reason: null,
    });
  });
});
