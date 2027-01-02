/** @vitest-environment node */
/**
 * A booking our team gives back whole while its member still owes the extra charge for it, on real Postgres: the charge
 * is written off. Nobody is asked for it, no job puts it on the sponsor, and money that still arrives goes back.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  type Booking,
  BOOKINGS,
  caseAbout,
  daysPass,
  paidLate,
  seen,
  type Unpaid,
  UNPAID_STATES,
  type UnpaidState,
} from "./harness-unpaid-charge";
import { held } from "./harness-extra-session";
import { booked, planOf } from "./harness-member-plan";
import { cancelAs, expertOf, KINDS } from "./harness-member-paid";
import { WRITTEN_OFF } from "../../../lib/payments/billing/overage-transitions";
import prisma from "../../../lib/prisma";
import {
  performCaseAction,
  quoteCaseRefund,
} from "../../../lib/support/case-actions";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { caseVersion, rowId, seedUser } from "../seed";

vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyDoorsOpenMock(),
);
runAsRegisteredPlatform();

/** Support recommends and approves a refund of `amountPaise`, or of all that is left. */
async function supportRefunds(
  c: Unpaid,
  {
    amountPaise,
    purpose,
  }: { amountPaise?: number; purpose?: "GOODWILL" | "PART_OF_OWED" } = {},
) {
  const operator = {
    userId: (await seedUser("ADMIN")).userId,
    role: "ADMIN" as const,
  };
  const caseId = await caseAbout(c);
  const probe = { paymentId: c.parentId };
  const { refundablePaise } = await prisma.$transaction((tx) =>
    quoteCaseRefund(tx, caseId, probe),
  );
  const recommendationId = rowId(
    await performCaseAction(caseId, operator, {
      action: "RECOMMEND_REFUND",
      clientActionId: randomUUID(),
      expectedUpdatedAt: await caseVersion(caseId),
      paymentId: c.parentId,
      reason: "The sound was bad",
      releasesSeat: amountPaise === undefined,
      amountPaise: amountPaise ?? refundablePaise,
      purpose,
    }),
  );
  await performCaseAction(caseId, operator, {
    action: "REVIEW_REFUND",
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(caseId),
    recommendationId,
    approve: true,
    reason: "Checked with both sides",
    confirm: "REFUND",
    expectedRefundablePaise: refundablePaise,
    expectedMemberPaise: 0,
  });
}

const WRITTEN = {
  status: "REVERSED",
  why: WRITTEN_OFF,
  dated: true,
  asked: [],
  told: 1,
  holds: 0,
  sponsor: 0,
  pay: 0,
  used: 0,
  past: 0,
  findings: [],
};
/** Written off now, after the jobs run and after the money arrives late. */
async function expectWrittenOff(c: Unpaid) {
  expect(await seen(c)).toEqual(WRITTEN);
  await daysPass(c);
  expect(await paidLate(c)).toBe(c.chargePaise);
  expect(await seen(c)).toEqual(WRITTEN);
}

const isPlan = (booking: Booking) => booking.startsWith("a mentorship");
const cases = (Object.keys(BOOKINGS) as Booking[]).flatMap((booking) =>
  (Object.keys(UNPAID_STATES) as UnpaidState[])
    .filter(
      (state) =>
        // Support refunds a booking its member pays whole only once the sponsor bears its price.
        !(booking.endsWith("pays whole") && state === "not paid yet") &&
        (state !== "lapsed and billed to the sponsor" ||
          booking.includes("invoice")),
    )
    .map((state) => [booking, state] as const),
);

it.each(cases)(
  "%s, the charge %s, refunded in full by support",
  async (booking, state) => {
    const c = await BOOKINGS[booking].make();
    await UNPAID_STATES[state](c);
    await supportRefunds(
      c,
      isPlan(booking) ? { purpose: "PART_OF_OWED" } : undefined,
    );
    await expectWrittenOff(c);
  },
);

it("all of a held mentorship's price given as goodwill: the expert keeps the pay", async () => {
  const c = await booked("INVOICE");
  await held(planOf(c), 4);
  await supportRefunds({ ...c, chargePaise: 335_400 }, { purpose: "GOODWILL" });
  expect(await seen({ ...c, chargePaise: 335_400 })).toEqual({
    ...WRITTEN,
    pay: 960_000,
  });
});

it("refunded in two parts: the last one writes off what the first left", async () => {
  const c =
    await BOOKINGS[
      "a consultation the sponsor pays in part, by invoice"
    ].make();
  await supportRefunds(c, { amountPaise: 50_000 });
  expect(await seen(c)).toMatchObject({
    status: "PENDING",
    asked: [c.chargePaise / 2],
    told: 1,
  });
  await supportRefunds(c);
  expect(await seen(c)).toEqual({ ...WRITTEN, told: 2 });
});

it("refunded in part, a mentorship's charge stays owed whole", async () => {
  const c = await BOOKINGS["a mentorship by invoice"].make();
  await supportRefunds(c, { amountPaise: 50_000, purpose: "PART_OF_OWED" });
  expect(await seen(c)).toMatchObject({
    status: "PENDING",
    asked: [c.chargePaise],
    told: 0,
  });
});

describe("ended by another door", () => {
  it("the expert cancels a consultation its member was to pay whole: the charge names why it closed", async () => {
    const c = await KINDS.consultation(false);
    await cancelAs(c, expertOf(c));
    await expectWrittenOff({ ...c, eventId: c.eventIdOfCharge });
  });
});
