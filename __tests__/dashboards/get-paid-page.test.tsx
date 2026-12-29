/**
 * @vitest-environment node
 */

/**
 * #1675 PR-Y2 — the Get-paid page. Y2-2: each account face and each
 * eligibility reason renders its own CTA/state, the PAN card shows the
 * Section 194-O sentence only while the PAN is missing, and no full account
 * number or PAN ever reaches the DOM; the reverse-penny-drop settle step
 * persists the masked row only (mock-Prisma call-shape assertion). Y2-3: the
 * Home row's predicate.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payoutAccount: {
      findUnique: vi.fn().mockResolvedValue(null),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "pa-new" }),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    expertPayout: { count: vi.fn().mockResolvedValue(0) },
    expertEarnings: { count: vi.fn().mockResolvedValue(0) },
    expertProfile: {
      findUniqueOrThrow: vi.fn(),
      count: vi.fn().mockResolvedValue(1),
    },
    expertTaxInfo: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ isPanVerified: true, panHolderName: "Asha Rao" }),
    },
    // The payee's change notice has no recipient here; it has its own database suite.
    user: { findMany: vi.fn().mockResolvedValue([]) },
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(),
  },
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn().mockResolvedValue("tok"),
  releaseLock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  __esModule: true,
  isRazorpayPayoutsConfigured: vi.fn(() => true),
  getRazorpayPayoutsService: vi.fn(),
}));

import * as React from "react";
import { readFileSync } from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import prisma from "@/lib/prisma";
import { getRazorpayPayoutsService } from "@/lib/payments/payouts/razorpay-payouts";
import { settleReversePennyDrop } from "@/lib/payments/payouts/reverse-penny-drop";
import {
  NAME_CHECK_LINE,
  NO_BANK_NAME_LINE,
  PROOF_OF_CONTROL_LINE,
  PROOF_OR_DOCUMENT_LINE,
  PAYOUT_ACCOUNT_WAIT_COPY,
  payoutRequirements,
} from "@/lib/payments/payouts/payout-requirements";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { payoutSetupNeeded } from "@/lib/data/needs-you";
import { deriveExpertActionItems } from "@/lib/dashboard/action-items";
import { GetPaidView } from "@/app/dashboard/expert/[expertId]/(features)/settings/get-paid/GetPaidClient";
import { verifiedAccountMessage } from "@/app/dashboard/expert/[expertId]/(features)/settings/get-paid/ReversePennyDrop";
import { chequeCaseDefaults } from "@/lib/payments/payouts/evidence-case";
import {
  CreateSupportCaseObjectSchema,
  refineCreateSupportCaseInput,
} from "@/lib/support/case-service";
import type { PayoutSetup } from "@/app/dashboard/expert/[expertId]/(features)/settings/get-paid/get-paid-api";

const FULL_ACCOUNT = "765432123456789";
const CP = "cp-1";

function account(
  overrides: Partial<PayoutSetup["accounts"][number]> = {},
): PayoutSetup["accounts"][number] {
  return {
    id: "pa-1",
    provider: "RAZORPAY",
    accountType: "BANK_ACCOUNT",
    accountHolderName: "Asha Rao",
    bankName: "HDFC",
    accountNumberLast4: "6789",
    ifscCode: "HDFC0000053",
    upiId: null,
    isVerified: true,
    nameCheck: "MATCHED",
    nameReview: null,
    bankRefused: false,
    isDefault: true,
    createdAt: new Date("2026-09-20T00:00:00Z"),
    ...overrides,
  };
}

type SetupOverrides = Omit<Partial<PayoutSetup>, "taxInfo"> & {
  taxInfo?: Partial<PayoutSetup["taxInfo"]>;
};

function setup(overrides: SetupOverrides = {}): PayoutSetup {
  const accounts = overrides.accounts ?? [];
  const taxInfo: PayoutSetup["taxInfo"] = {
    hasTaxInfo: false,
    panMasked: null,
    panHolderName: null,
    isPanVerified: false,
    gstin: null,
    isGstinVerified: false,
    country: "IN",
    isIndianResident: true,
    taxEntityType: null,
    msmeStatus: "NONE",
    udyamNumber: null,
    msmeWrittenAgreement: false,
    ...overrides.taxInfo,
  };
  const defaultAccount = accounts.find((a) => a.isDefault) ?? null;
  return {
    accounts,
    requirements: payoutRequirements({
      expertProfileId: CP,
      taxInfo: taxInfo.panMasked
        ? {
            panLast4: taxInfo.panMasked.slice(-4),
            panHolderName: taxInfo.panHolderName,
            gstin: taxInfo.gstin,
            taxEntityType: taxInfo.taxEntityType,
          }
        : null,
      defaultAccount,
      earningsCount: 1,
      isIndianResident: true,
      livePayoutsEnabled: true,
    }),
    eligibilityReason: null,
    readyAmount: 0,
    minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    livePayoutsEnabled: true,
    razorpayConfigured: true,
    ...overrides,
    taxInfo,
  };
}

function render(s: PayoutSetup): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <GetPaidView expertId={CP} setup={s} />
    </QueryClientProvider>,
  );
}

describe("Y2-2 Get-paid page faces", () => {
  it("no account → both ways in; PAN missing → the 194-O sentence", () => {
    const html = render(setup({ eligibilityReason: "NO_ACCOUNT" }));
    expect(html).toContain("Show the ₹1 request");
    expect(html).toContain("Add a payout account");
    expect(html).toContain("Add a bank account or UPI ID");
    expect(html).toContain(
      "Without a PAN the law makes us withhold more tax (Section 194-O)",
    );
    expect(html).toContain("Not added");
    expect(html).toContain(PAYOUT_ACCOUNT_WAIT_COPY);
  });

  it("the ₹1 result names the account that paid, and says so when payouts still go elsewhere", () => {
    const proven = {
      accountNumberLast4: "4321",
      nameCheck: "MATCHED",
      nameReview: null,
    };
    expect(verifiedAccountMessage({ ...proven, isDefault: true })).toBe(
      "Payouts will go to •••• 4321.",
    );
    expect(
      verifiedAccountMessage({
        ...proven,
        isDefault: true,
        nameCheck: "REFUSED",
      }),
    ).toBe(NAME_CHECK_LINE.REFUSED);
    expect(verifiedAccountMessage({ ...proven, isDefault: false })).toBe(
      "•••• 4321 is verified and saved. Payouts still go to your current account.",
    );
  });

  it("unverified → penny-drop copy and Check again; verified → masked tail and Change", () => {
    const pending = render(
      setup({
        accounts: [account({ isVerified: false, nameCheck: null })],
        eligibilityReason: "UNVERIFIED",
      }),
    );
    expect(pending).toContain("Pending verification");
    expect(pending).toContain("Check again");
    expect(pending).toContain("waiting on the ₹1 verification");

    const verified = render(
      setup({
        accounts: [account()],
        taxInfo: { panMasked: "XXXXXX234F", taxEntityType: "INDIVIDUAL" },
        eligibilityReason: "BELOW_MINIMUM",
      }),
    );
    expect(verified).toContain("•••• 6789");
    expect(verified).toContain("Change");
    expect(verified).toContain("PAN XXXXXX234F");
    expect(verified).toContain("Individual");
    expect(verified).not.toContain("Section 194-O");
    expect(verified).toContain("reaches ₹250.");
    expect(verified).not.toContain(FULL_ACCOUNT);
  });

  it("the bank's stored no → the failed badge and what to do next, on a fresh load", () => {
    const html = render(
      setup({
        accounts: [
          account({ isVerified: false, nameCheck: null, bankRefused: true }),
        ],
        eligibilityReason: "UNVERIFIED",
      }),
    );
    expect(html).toContain("Verification failed");
    expect(html).toContain(
      "The bank couldn&#x27;t confirm this account, so we can&#x27;t pay into it. Press Change to check the details and enter them again. If they are right, press Check again.",
    );
    expect(html).toContain("Payouts can&#x27;t start until the bank confirms");
    expect(html).not.toContain("Pending verification");
    expect(html).not.toContain("waiting on the ₹1 verification");
  });

  it.each([
    ["AWAITING_PAN_NAME", "Waiting for your PAN", "PAN_NOT_CONFIRMED"],
    ["NEEDS_REVIEW", "Name under review", "NAME_UNDER_REVIEW"],
    ["REFUSED", "Name not confirmed", "NAME_MISMATCH"],
  ] as const)(
    "an account held at %s shows its badge and its line, never the bank's name, and no Check again",
    (nameCheck, badge, eligibilityReason) => {
      const html = render(
        setup({
          accounts: [account({ isVerified: false, nameCheck })],
          eligibilityReason,
        }),
      );
      expect(html).toContain(badge);
      expect(html).toContain(
        NAME_CHECK_LINE[nameCheck].replaceAll("'", "&#x27;"),
      );
      expect(html).not.toContain("Your bank has this account under");
      expect(html).not.toContain("Check again");
    },
  );

  it("a refused account reads the owner-approved line, which claims no mismatch it cannot know", () => {
    const html = render(
      setup({
        accounts: [account({ isVerified: false, nameCheck: "REFUSED" })],
        eligibilityReason: "NAME_MISMATCH",
      }),
    );
    expect(html).toContain(
      "We couldn&#x27;t confirm that this account is in the name on your PAN. Add an account in your own name, or send a cancelled cheque or bank statement for this account to support so our team can review it.",
    );
    expect(html).toContain("Name not confirmed");
    expect(html).toContain(
      "We couldn&#x27;t confirm that your account is in the name on your PAN, so payouts cannot go to it.",
    );
    expect(html).toContain(
      "We couldn&#x27;t confirm that your bank account is in the name on your PAN",
    );
    expect(html).not.toMatch(/does(n&#x27;t| not) match/);
  });

  it("an account the bank gave no name for says so, not that the names are close", () => {
    const html = render(
      setup({
        accounts: [
          account({
            isVerified: false,
            nameCheck: "NEEDS_REVIEW",
            nameReview: "NO_BANK_NAME",
          }),
        ],
        eligibilityReason: "NAME_UNDER_REVIEW",
      }),
    );
    expect(html).toContain(NO_BANK_NAME_LINE.replaceAll("'", "&#x27;"));
    expect(html).not.toContain("close to the name on your PAN");
  });

  it("a typed account whose name matches says so and offers the ₹1 from it", () => {
    const html = render(
      setup({
        accounts: [
          account({
            isVerified: false,
            nameCheck: "NEEDS_REVIEW",
            nameReview: "PROOF_OF_CONTROL",
          }),
        ],
        eligibilityReason: "NAME_UNDER_REVIEW",
      }),
    );
    expect(html).toContain(PROOF_OF_CONTROL_LINE.replaceAll("'", "&#x27;"));
    expect(html).toContain("Show the ₹1 request");
    expect(html).not.toContain("close to the name on your PAN");
  });

  it.each([
    ["PROOF_OR_DOCUMENT", PROOF_OR_DOCUMENT_LINE, true, true],
    [
      "NO_BANK_NAME_PROOF_OR_DOCUMENT",
      "Your bank didn't share the name on this account. Send ₹1 from this account with your UPI app, or send us a cancelled cheque or bank statement, and our team will check it.",
      true,
      true,
    ],
    [
      "NO_BANK_NAME_DOCUMENT",
      "Your bank didn't share the name on this account. Send us a cancelled cheque or bank statement and our team will check it.",
      false,
      true,
    ],
    ["NO_BANK_NAME", NO_BANK_NAME_LINE, false, false],
    ["PROOF_OF_CONTROL", PROOF_OF_CONTROL_LINE, true, false],
    [null, NAME_CHECK_LINE.NEEDS_REVIEW, false, false],
  ] as const)(
    "an account under review noted %s shows %j, with the ₹1 panel %s and the cheque button %s",
    (nameReview, line, rupee, cheque) => {
      const html = render(
        setup({
          accounts: [
            account({
              isVerified: false,
              nameCheck: "NEEDS_REVIEW",
              nameReview,
            }),
          ],
          eligibilityReason: "NAME_UNDER_REVIEW",
        }),
      );
      expect(html).toContain(line.replaceAll("'", "&#x27;"));
      expect(html.includes("Show the ₹1 request")).toBe(rupee);
      expect(html.includes("Send a cancelled cheque")).toBe(cheque);
    },
  );

  it("a refused account offers the cheque, an account the team is checking does not, and the case parses as the case route parses it", () => {
    const shown = (nameCheck: "REFUSED" | "NEEDS_REVIEW") =>
      render(
        setup({ accounts: [account({ isVerified: false, nameCheck })] }),
      ).includes("Send a cancelled cheque");
    expect([shown("REFUSED"), shown("NEEDS_REVIEW")]).toEqual([true, false]);
    const body = {
      ...chequeCaseDefaults("pa-1", "•••• 6789"),
      category: "PAN_CARD_MISMATCH",
      ownershipScope: "PERSONAL",
      clientIntakeId: "intake-1",
    };
    expect(
      CreateSupportCaseObjectSchema.superRefine(
        refineCreateSupportCaseInput,
      ).parse({ ...body, requesterUserId: "u-1", submitterUserId: "u-1" }),
    ).toMatchObject(body);
  });

  it.each([
    ["LIVE_PAYOUTS_OFF", "Payouts begin at launch"],
    ["NON_INDIA", "Indian bank accounts"],
  ] as const)("%s reads its own line", (reason, copy) => {
    expect(render(setup({ eligibilityReason: reason }))).toContain(copy);
  });
});

describe("Y2-2 reverse penny drop persists a reference-only row", () => {
  it("writes last4 + IFSC + fund-account id and never the full account number", async () => {
    const svc = {
      fetchFundAccountValidation: vi.fn().mockResolvedValue({
        id: "fav_1",
        status: "completed",
        referenceId: CP,
        accountStatus: "valid",
        registeredName: "ASHA RAO",
        nameMatchScore: null,
        failureReason: null,
        bankAccount: {
          accountNumber: FULL_ACCOUNT,
          ifsc: "HDFC0000053",
          bankName: "HDFC",
          accountType: "Savings",
        },
        upiIntent: null,
      }),
      createContact: vi.fn().mockResolvedValue({ id: "cont_1" }),
      createFundAccount: vi.fn().mockResolvedValue({ id: "fa_1" }),
    };
    (getRazorpayPayoutsService as Mock).mockReturnValue(svc);
    // No account yet → the new account is default.
    (prisma.$transaction as Mock).mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    (prisma.expertProfile.findUniqueOrThrow as Mock).mockResolvedValue({
      user: { name: "Asha", email: "a@x.in" },
      payoutAccounts: [],
    });
    (prisma.payoutAccount.create as Mock).mockImplementation(async function ({
      data,
    }: {
      data: Record<string, unknown>;
    }) {
      return {
        id: "pa-new",
        ...data,
      };
    });

    const outcome = await settleReversePennyDrop(CP, "fav_1");
    expect(outcome.status).toBe("verified");

    const call = (prisma.payoutAccount.create as Mock).mock.calls[0][0];
    expect(call.data).toMatchObject({
      accountNumberLast4: "6789",
      ifscCode: "HDFC0000053",
      razorpayFundAccId: "fa_1",
      razorpayContactId: "cont_1",
      accountHolderName: "ASHA RAO",
      fundAccountValidationId: "fav_1",
      bankRegisteredName: "ASHA RAO",
      nameCheck: "MATCHED",
      isVerified: true,
      isDefault: true,
    });
    expect(JSON.stringify(call)).not.toContain(FULL_ACCOUNT);
    // The full number goes to RazorpayX once, to mint the fund account.
    expect(
      svc.createFundAccount.mock.calls[0][0].bankAccount.accountNumber,
    ).toBe(FULL_ACCOUNT);
  });

  it("refuses a validation minted for someone else and stays pending until the rupee lands", async () => {
    const svc = {
      fetchFundAccountValidation: vi
        .fn()
        .mockResolvedValueOnce({
          id: "fav_2",
          status: "created",
          referenceId: "cp-other",
        })
        .mockResolvedValueOnce({
          id: "fav_3",
          status: "created",
          referenceId: CP,
        }),
    };
    (getRazorpayPayoutsService as Mock).mockReturnValue(svc);
    await expect(settleReversePennyDrop(CP, "fav_2")).rejects.toMatchObject({
      code: "RPD_NOT_YOURS",
    });
    await expect(settleReversePennyDrop(CP, "fav_3")).resolves.toEqual({
      status: "pending",
    });
  });
});

describe("Y2-3 Home needs-you row", () => {
  const reqs = (overrides: Partial<Parameters<typeof payoutRequirements>[0]>) =>
    payoutRequirements({
      expertProfileId: CP,
      taxInfo: null,
      defaultAccount: null,
      earningsCount: 1,
      isIndianResident: true,
      livePayoutsEnabled: false,
      ...overrides,
    });

  it("flag off + no account + one earning → row; flag off + verified account → none; no earnings → none", () => {
    expect(
      payoutSetupNeeded({ requirements: reqs({}), earningsCount: 1 }),
    ).toBe(true);
    expect(
      payoutSetupNeeded({
        requirements: reqs({
          defaultAccount: { isVerified: false, nameCheck: null },
        }),
        earningsCount: 2,
      }),
    ).toBe(true);
    expect(
      payoutSetupNeeded({
        requirements: reqs({
          defaultAccount: { isVerified: true, nameCheck: "MATCHED" },
        }),
        earningsCount: 2,
      }),
    ).toBe(false);
    expect(
      payoutSetupNeeded({
        requirements: reqs({ earningsCount: 0 }),
        earningsCount: 0,
      }),
    ).toBe(false);
  });

  it("the row words itself by the flag and links to the settings route", () => {
    const base = {
      pendingApprovals: 0,
      basePath: `/dashboard/expert/${CP}`,
      payoutSetupNeeded: true,
    };
    const off = deriveExpertActionItems({
      ...base,
      livePayoutsEnabled: false,
    });
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({
      key: "payout-setup",
      title: "Add your bank account — payouts begin at launch",
      ctaHref: `/dashboard/expert/${CP}/settings/get-paid`,
    });
    expect(
      deriveExpertActionItems({ ...base, livePayoutsEnabled: true })[0].title,
    ).toBe("Add your bank account to get paid");
  });
});

describe("Y2-2 the server page imports no client-module function", () => {
  it("page.tsx takes only the default component from GetPaidClient.tsx and its key from a directive-free module", () => {
    const dir = path.join(
      process.cwd(),
      "app/dashboard/expert/[expertId]/(features)/settings/get-paid",
    );
    const page = readFileSync(path.join(dir, "page.tsx"), "utf8");
    const fromClient = page.match(
      /import\s*\{([^}]*)\}\s*from\s*"\.\/GetPaidClient"/,
    );
    expect(fromClient?.[1].trim()).toBe("GetPaidClient");
    expect(page).toContain('from "./payout-setup-keys"');
    const keys = readFileSync(path.join(dir, "payout-setup-keys.ts"), "utf8");
    expect(keys).not.toMatch(/^"use client"/m);
    expect(keys).not.toMatch(/^import /m);
  });
});
