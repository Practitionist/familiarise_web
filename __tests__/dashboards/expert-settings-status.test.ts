/**
 * @vitest-environment node
 */

/** The hub's statuses: states only leave the server, and only what the expert must act on is listed. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  expertProfile: { findUniqueOrThrow: vi.fn() },
  expertTaxInfo: { findUnique: vi.fn() },
  payoutAccount: { findFirst: vi.fn() },
  expertEarnings: { count: vi.fn(), aggregate: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: db }));

import { readExpertSettingsStatus } from "@/lib/data/expert-settings-status";
import { expertSettingsStatusSchema } from "@/schemas/expert-settings-status";

const TAX = {
  panLast4: "234F",
  panHolderName: "Asha Rao",
  isPanVerified: true,
  gstin: null,
  isGstinVerified: false,
  country: "IN",
  isIndianResident: true,
  taxEntityType: "INDIVIDUAL",
};

beforeEach(() => {
  vi.clearAllMocks();
  db.expertProfile.findUniqueOrThrow.mockResolvedValue({
    verificationStatus: "VERIFIED",
    bookingMode: "INSTANT",
    isAcceptingRequests: true,
  });
  db.expertTaxInfo.findUnique.mockResolvedValue(TAX);
  db.payoutAccount.findFirst.mockResolvedValue({
    isVerified: true,
    nameCheck: "MATCHED",
    payoutsAllowedFromAt: null,
    payoutsFrozenAt: null,
  });
});

describe("readExpertSettingsStatus", () => {
  it("a set-up expert reads Verified, open and Ready, with nothing to do", async () => {
    const status = await readExpertSettingsStatus("ep-1");

    expect(status).toEqual({
      sections: {
        verification: { label: "Verified", tone: "success" },
        booking: { label: "Instant booking, open", tone: "success" },
        "get-paid": { label: "Ready", tone: "success" },
      },
      needs: [],
    });
    expect(expertSettingsStatusSchema.parse(status)).toEqual(status);
    expect(JSON.stringify(status)).not.toMatch(/234F|Asha/);
  });

  it("names the first thing missing and lists it with one action", async () => {
    db.expertProfile.findUniqueOrThrow.mockResolvedValue({
      verificationStatus: "REJECTED",
      bookingMode: "REQUEST",
      isAcceptingRequests: false,
    });
    db.payoutAccount.findFirst.mockResolvedValue(null);
    db.expertTaxInfo.findUnique.mockResolvedValue(null);

    const status = await readExpertSettingsStatus("ep-1");

    expect(status.sections.verification.label).toBe("Not approved");
    expect(status.sections.booking.label).toBe(
      "Review first, not taking bookings",
    );
    expect(status.sections["get-paid"].label).toBe("Bank account missing");
    // A pause is the expert's own choice, so it is not listed as something to do.
    expect(status.needs.map((n) => [n.section, n.action, n.anchor])).toEqual([
      ["verification", "Fix and send again", null],
      ["get-paid", "Add bank account", "account"],
    ]);
  });

  it("a step that waits on our team is shown but not listed", async () => {
    db.expertProfile.findUniqueOrThrow.mockResolvedValue({
      verificationStatus: "UNDER_REVIEW",
      bookingMode: "INSTANT",
      isAcceptingRequests: true,
    });
    db.payoutAccount.findFirst.mockResolvedValue({
      isVerified: false,
      nameCheck: "NEEDS_REVIEW",
    });

    const status = await readExpertSettingsStatus("ep-1");

    expect(status.sections["get-paid"]).toEqual({
      label: "Name under review",
      tone: "info",
    });
    expect(status.needs).toEqual([]);
  });
});
