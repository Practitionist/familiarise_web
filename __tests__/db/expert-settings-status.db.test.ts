/**
 * The expert Settings front page read on real Postgres: states for a finished,
 * an unfinished, a rejected and a waiting expert, with no account, PAN or
 * document value in the result.
 */
import type { ExpertVerificationStatus, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import prisma from "../../lib/prisma";
import { readExpertSettingsStatus } from "../../lib/data/expert-settings-status";
import { expertSettingsStatusSchema } from "../../schemas/expert-settings-status";
import { seedHost } from "./booking/harness";

const SECRETS = [
  "234F",
  "Asha Rao",
  "29ABCDE1234F1Z5",
  "9876",
  "HDFC0000123",
  "asha@upi",
  "Registered Bank Name",
];

async function expert(
  profile: Prisma.ExpertProfileUncheckedUpdateInput & {
    verificationStatus: ExpertVerificationStatus;
  },
  opts: {
    account?: Partial<Prisma.PayoutAccountUncheckedCreateInput>;
    tax?: boolean;
  } = {},
) {
  const { expertProfileId } = await seedHost();
  await prisma.expertProfile.update({
    where: { id: expertProfileId },
    data: profile,
  });
  if (opts.tax) {
    await prisma.expertTaxInfo.create({
      data: {
        expertProfileId,
        panEncrypted: new Uint8Array([1, 2, 3]),
        panLast4: "234F",
        panHolderName: "Asha Rao",
        isPanVerified: true,
        gstin: "29ABCDE1234F1Z5",
        taxEntityType: "INDIVIDUAL",
      },
    });
  }
  if (opts.account) {
    await prisma.payoutAccount.create({
      data: {
        expertProfileId,
        provider: "RAZORPAY",
        isDefault: true,
        accountHolderName: "Asha Rao",
        accountNumberLast4: "9876",
        ifscCode: "HDFC0000123",
        upiId: "asha@upi",
        bankRegisteredName: "Registered Bank Name",
        ...opts.account,
      },
    });
  }
  return expertProfileId;
}

async function read(expertProfileId: string) {
  const status = await readExpertSettingsStatus(expertProfileId);
  expect(expertSettingsStatusSchema.parse(status)).toEqual(status);
  for (const secret of SECRETS) {
    expect(JSON.stringify(status)).not.toContain(secret);
  }
  return status;
}

const needsOf = (status: Awaited<ReturnType<typeof read>>) =>
  status.needs.map((n) => [n.section, n.action, n.anchor]);

describe("readExpertSettingsStatus", () => {
  it("a finished expert reads Verified, open and Ready, with nothing to do", async () => {
    const id = await expert(
      {
        verificationStatus: "VERIFIED",
        bookingMode: "INSTANT",
        isAcceptingRequests: true,
      },
      { tax: true, account: { isVerified: true, nameCheck: "MATCHED" } },
    );

    await expect(read(id)).resolves.toEqual({
      sections: {
        verification: { label: "Verified", tone: "success" },
        booking: { label: "Instant booking, open", tone: "success" },
        "get-paid": { label: "Ready", tone: "success" },
      },
      needs: [],
    });
  });

  it("an unfinished expert is told to submit and to add an account", async () => {
    const id = await expert({ verificationStatus: "PENDING_VERIFICATION" });

    const status = await read(id);

    expect(status.sections.verification.tone).toBe("warning");
    expect(status.sections["get-paid"].label).toBe("Bank account missing");
    expect(needsOf(status)).toEqual([
      ["verification", "Submit for verification", null],
      ["get-paid", "Add bank account", "account"],
    ]);
  });

  it("a rejected expert reads Not approved, and a pause is not listed as something to do", async () => {
    const id = await expert({
      verificationStatus: "REJECTED",
      bookingMode: "REQUEST",
      isAcceptingRequests: false,
    });

    const status = await read(id);

    expect(status.sections.verification.label).toBe("Not approved");
    expect(status.sections.booking).toEqual({
      label: "Review first, not taking bookings",
      tone: "neutral",
    });
    expect(needsOf(status)).toEqual([
      ["verification", "Fix and send again", null],
      ["get-paid", "Add bank account", "account"],
    ]);
  });

  it("a step that waits on our team is shown but not listed", async () => {
    const id = await expert(
      { verificationStatus: "UNDER_REVIEW" },
      { tax: true, account: { isVerified: false, nameCheck: "NEEDS_REVIEW" } },
    );

    const status = await read(id);

    expect(status.sections["get-paid"]).toEqual({
      label: "Name under review",
      tone: "info",
    });
    expect(status.needs).toEqual([]);
  });
});
