/**
 * @vitest-environment node
 */

/**
 * The payout detail read binds the payout and its earnings to the consultant
 * profile in the WHERE: another consultant's payout never comes back.
 */

import { expect, it, vi } from "vitest";
type Where = { id: string; expertProfileId: string };
/** The read's argument, as far as these tests look at it. */
type FindFirstArg = {
  where: Where;
  select: Record<string, unknown> & {
    earnings: { where: { expertProfileId: string } };
  };
};
const T = vi.hoisted(() => new Date("2026-10-01T00:00:00Z"));
const ROWS = vi.hoisted(() => [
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
    providerPayoutId: "pout_owner",
    gatewayStatus: "PROCESSED",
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
]);
// Claimed for sending, with no reply from the gateway yet.
const CLAIMED = vi.hoisted(() => ({
  ...ROWS[0],
  id: "po-claimed",
  status: "PROCESSING",
  gatewayUtr: null,
  providerPayoutId: null,
  gatewayStatus: null,
}));
// Sent, with RazorpayX's own status as each case sets it.
const SENT = vi.hoisted(() => (id: string, gatewayStatus: string | null) => ({
  ...CLAIMED,
  id,
  providerPayoutId: `pout_${id}`,
  gatewayStatus,
}));
// Sent on Monday; RazorpayX's status was stored by a status read on Wednesday, which leaves updatedAt alone.
const SENT_MON = vi.hoisted(() => new Date("2026-10-05T04:00:00Z"));
const READ_WED = vi.hoisted(() => new Date("2026-10-07T06:00:00Z"));
const READ_LATER = vi.hoisted(
  () => (id: string, gatewayStatus: string | null) => ({
    ...SENT(id, gatewayStatus),
    processedAt: null,
    updatedAt: SENT_MON,
    gatewayStatusAt: gatewayStatus ? READ_WED : null,
  }),
);
const GATEWAY_ROWS = vi.hoisted(() => [
  READ_LATER("po-read-processing", "PROCESSING"),
  READ_LATER("po-read-failed", "FAILED"),
  READ_LATER("po-read-legacy", null),
  SENT("po-queued", "QUEUED"),
  SENT("po-processing", "PROCESSING"),
  SENT("po-failed", "FAILED"),
  SENT("po-legacy", null),
]);

const findFirst = vi.hoisted(() =>
  vi.fn(async ({ where }: FindFirstArg) => {
    return (
      [...ROWS, CLAIMED, ...GATEWAY_ROWS].find(
        (r) => r.id === where.id && r.expertProfileId === where.expertProfileId,
      ) ?? null
    );
  }),
);

vi.mock("../../lib/prisma", () => ({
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
  const call = findFirst.mock.calls.at(-1)?.[0];
  expect(call?.where.expertProfileId).toBe("cp-intruder");
  expect(call?.select.earnings.where.expertProfileId).toBe("cp-intruder");
});

it("a claimed payout the gateway has not acknowledged is being sent, and no gateway id leaves the server", async () => {
  const claimed = await readConsultantPayoutDetail({
    payoutId: "po-claimed",
    expertProfileId: "cp-owner",
  });
  expect(claimed?.submitted).toBe(false);
  expect(claimed?.timeline.map((step) => step.label)).toEqual([
    "Queued",
    "Approved",
    "Being sent",
  ]);
  const paid = await readConsultantPayoutDetail({
    payoutId: "po-1",
    expertProfileId: "cp-owner",
  });
  expect(paid?.submitted).toBe(true);
  expect(JSON.stringify([claimed, paid])).not.toMatch(/pout_|providerPayoutId/);
});

it("a sent payout's last step follows RazorpayX's status, and reads sent only once RazorpayX is processing it", async () => {
  const read = (payoutId: string) =>
    readConsultantPayoutDetail({ payoutId, expertProfileId: "cp-owner" });
  const steps = async (payoutId: string) =>
    (await read(payoutId))?.timeline.map((s) => [s.label, s.at]);
  expect(await steps("po-queued")).toEqual([
    ["Queued", T],
    ["Approved", T],
  ]);
  expect((await steps("po-processing"))?.map(([label]) => label)).toEqual([
    "Queued",
    "Approved",
    "Sent to your bank",
  ]);
  expect((await steps("po-failed"))?.map(([label]) => label)).toEqual([
    "Queued",
    "Approved",
    "Being sent",
  ]);
  expect((await steps("po-legacy"))?.map(([label]) => label)).toEqual([
    "Queued",
    "Approved",
    "Sent to your bank",
  ]);
  expect((await read("po-queued"))?.gatewayStatus).toBe("QUEUED");
  expect(findFirst.mock.calls.at(-1)?.[0].select).toMatchObject({
    gatewayStatus: true,
    gatewayStatusAt: true,
  });
});

it("the sent step is dated by RazorpayX's report; with no status stored, by the row's last write", async () => {
  const lastStep = async (payoutId: string) =>
    (
      await readConsultantPayoutDetail({
        payoutId,
        expertProfileId: "cp-owner",
      })
    )?.timeline.at(-1);
  expect(await lastStep("po-read-processing")).toEqual({
    label: "Sent to your bank",
    at: READ_WED,
  });
  // RazorpayX's failure dates its end, not the sending, so "Being sent" keeps the row's time.
  expect(await lastStep("po-read-failed")).toEqual({
    label: "Being sent",
    at: SENT_MON,
  });
  expect(await lastStep("po-read-legacy")).toEqual({
    label: "Sent to your bank",
    at: SENT_MON,
  });
});
