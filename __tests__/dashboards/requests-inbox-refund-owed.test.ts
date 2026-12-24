/**
 * @vitest-environment node
 */

/**
 * A cancel records the refund it owes before the gateway sends it. The Requests
 * row says that refund is on its way, as the appointment page does. Stored rows
 * go through the inbox's real query, so a mapper that drops the column fails.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).inboxPrismaModule(),
);

import { deriveBookingPresentation } from "@/lib/dashboard/money-state";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import prisma from "@/lib/prisma";
import { UTC_ZONE } from "@/lib/time/viewer-zone";
import { projectRow } from "../fixtures/prisma-projection";
import {
  CP,
  NOW,
  paidUnallocatedSubscription,
  serve,
} from "../fixtures/requests-inbox";

const PAID_PAISE = 2_400_000;

async function moneyShown(refundOwedPaise: number | null) {
  const { appointment } = paidUnallocatedSubscription;
  const served = serve([
    {
      ...paidUnallocatedSubscription,
      appointment: {
        ...appointment,
        payments: appointment.payments.map((p) => ({ ...p, refundOwedPaise })),
      },
    },
  ]);
  const { mentorship } = prisma as unknown as Record<
    string,
    Record<string, Mock>
  >;
  mentorship.findMany.mockImplementation(async (args) =>
    (await served.findMany(args)).map((row) => projectRow(row, args)),
  );
  mentorship.count.mockImplementation(served.count);
  const { rows } = await readRequestsInbox({
    expertProfileId: CP,
    type: "subscription",
    sort: "priority",
    page: 1,
    now: NOW,
  });
  expect(rows).toHaveLength(1);
  return deriveBookingPresentation(rows[0].presentation, "EXPERT", {
    now: NOW,
    viewerZone: UTC_ZONE,
  }).moneyState;
}

beforeEach(() => {
  vi.mocked(prisma.orgMembership.findMany).mockResolvedValue([]);
});

it("says a recorded refund is on its way before the gateway has it", async () => {
  expect((await moneyShown(PAID_PAISE)).state).toBe("REFUND_PENDING");
  expect((await moneyShown(500_000)).state).toBe("PARTIALLY_REFUNDED");
});

it("says nothing of a refund when none is owed", async () => {
  expect((await moneyShown(null)).state).toBe("PAID");
});
