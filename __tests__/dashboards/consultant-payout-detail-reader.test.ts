/**
 * @jest-environment node
 */

/**
 * The payout detail read binds the payout and its earnings to the consultant
 * profile in the WHERE: another consultant's payout never comes back.
 */

type Where = { id: string; expertProfileId: string };
const T = new Date("2026-10-01T00:00:00Z");
const ROWS = [
  {
    id: "po-1",
    expertProfileId: "cp-owner",
    status: "COMPLETED",
    method: "BANK_TRANSFER",
    currency: "INR",
    amountPaise: 10000,
    tdsAmountPaise: 100,
    netAmountPaise: 9900,
    tdsRateAppliedBps: 100,
    tdsFinancialYear: "2026-27",
    gatewayUtr: "UTR123",
    failureReason: null,
    createdAt: T,
    approvedAt: T,
    processedAt: T,
    updatedAt: T,
    earnings: [
      {
        id: "e-1",
        grossAmountPaise: 12500,
        expertSharePaise: 10000,
        payment: {
          createdAt: T,
          capturedAt: null,
          description: null,
          appointment: {
            consultation: { consultationPlan: { title: "Career call" } },
          },
        },
      },
    ],
  },
];

const findFirst = jest.fn(async ({ where }: { where: Where }) => {
  return (
    ROWS.find(
      (r) => r.id === where.id && r.expertProfileId === where.expertProfileId,
    ) ?? null
  );
});

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: { findFirst: (arg: never) => findFirst(arg) },
    ledgerTransaction: { findMany: async () => [] },
  },
}));

import { readConsultantPayoutDetail } from "@/lib/data/consultant-payout-detail";

it("returns the owner's payout with its UTR and linked earnings", async () => {
  const out = await readConsultantPayoutDetail({
    payoutId: "po-1",
    expertProfileId: "cp-owner",
  });
  expect(out).toMatchObject({
    netPaise: 9900,
    tdsPaise: 100,
    utr: "UTR123",
    earnings: [{ offering: "Career call", sharePaise: 10000 }],
  });
});

it("never returns another consultant's payout", async () => {
  const out = await readConsultantPayoutDetail({
    payoutId: "po-1",
    expertProfileId: "cp-intruder",
  });
  expect(out).toBeNull();
  const call = findFirst.mock.calls.at(-1)?.[0] as unknown as {
    where: Where;
    select: { earnings: { where: { expertProfileId: string } } };
  };
  expect(call.where.expertProfileId).toBe("cp-intruder");
  expect(call.select.earnings.where.expertProfileId).toBe("cp-intruder");
});
