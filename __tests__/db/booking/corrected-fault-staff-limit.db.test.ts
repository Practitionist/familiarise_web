/**
 * The staff limits on a correction of who lost a session, on real Postgres: it moves the expert's pay, so a STAFF
 * member's is refused above ₹5,000 on one payment, or past ₹30,000 in 24 hours together with refunds. ADMIN is not limited.
 */
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import { randomUUID } from "node:crypto";
import type { OccurrenceOutcome } from "@prisma/client";
import prisma from "../../../lib/prisma";
import type { OpsActor } from "../../../lib/backoffice/ops-action-log";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  decideWithinStaffLimit,
  previewSessionDecision,
} from "../../../lib/backoffice/session-refund-limit";
import { rollingRefundPaise } from "../../../lib/support/money-policy";
import { seedUser } from "../seed";
import { realRefundsEachTest, ruled } from "./harness-class-pay";
import { expertBooks, noMakeUp, paySent } from "./harness-pay-by-fault";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { deliverFailure } from "./harness-payout-failures";
import { payoutDoublesForSuite } from "./harness-payout-mocks";

openPayoutControlsForSuite();
payoutDoublesForSuite();
realRefundsEachTest();

const OURS = "PLATFORM_OUTAGE";
const THEIRS = "CUT_SHORT";
/** Class prices whose one session of four pays the expert ₹6,000 and ₹4,000. */
const PAYS_6000 = 3_000_000;
const PAYS_4000 = 2_000_000;

const operator = async (role: "STAFF" | "ADMIN"): Promise<OpsActor> => ({
  userId: (await seedUser(role)).userId,
  role,
});
const logged = (
  actor: OpsActor,
  action: string,
  targetId: string,
  after: object,
) =>
  prisma.opsActionLog.create({
    data: {
      actorUserId: actor.userId,
      actorRole: "STAFF",
      surface: "classSeries.support",
      action,
      targetKind: "AppointmentOccurrence",
      targetId,
      reason: "database tier",
      after: { ...after },
    },
  });
const counted = (actor: OpsActor) =>
  rollingRefundPaise(prisma, actor.userId, new Date());

/** Four sessions paid, or on their way when `paid` is false, the last lost and refunded under `first`. */
async function lostUnder(
  first: typeof OURS | typeof THEIRS,
  price: number,
  paid = true,
) {
  const w = await paySent(4, paid, price);
  await ruled(w.cls, 4, first);
  await noMakeUp(w, 4);
  return { ...w, occurrenceId: w.cls.occurrenceIds[3] };
}

/** The door's own path: the limit, then the ruling; `meanwhile` runs between the two. */
const correct = async (
  actor: OpsActor,
  occurrenceId: string,
  outcome: OccurrenceOutcome,
  meanwhile?: () => Promise<unknown>,
) => {
  const { release } = await decideWithinStaffLimit(
    {
      actor,
      recordIntent: async (after) => {
        await logged(actor, "session.set-outcome", occurrenceId, after);
        await meanwhile?.();
      },
    },
    { occurrenceId, decision: outcome },
    (assertInTx) =>
      overturnSessionOutcome({
        occurrenceId,
        outcome,
        actorUserId: actor.userId,
        assertInTx,
      }),
  );
  await release?.();
};

describe.each([
  ["the expert's to ours", THEIRS, OURS],
  ["ours to the expert's", OURS, THEIRS],
] as const)("corrected from %s", (_, first, later) => {
  it("₹6,000: staff are refused with nothing changed, an admin decides it", async () => {
    const w = await lostUnder(first, PAYS_6000);
    const before = await expertBooks(w);
    const staff = await operator("STAFF");

    await expect(correct(staff, w.occurrenceId, later)).rejects.toMatchObject({
      code: "ADMIN_REQUIRED",
    });
    expect(await expertBooks(w)).toEqual(before);
    expect(await counted(staff)).toBe(0);

    await correct(await operator("ADMIN"), w.occurrenceId, later);
    expect(await expertBooks(w)).not.toEqual(before);
  });

  it("₹4,000: staff may, and it counts toward their ₹30,000", async () => {
    const w = await lostUnder(first, PAYS_4000);
    const staff = await operator("STAFF");

    await correct(staff, w.occurrenceId, later);

    expect(await counted(staff)).toBe(400_000);
  });
});

it("₹4,000 after ₹27,000 of refunds that day: refused, and the dialog says so without calling it a refund", async () => {
  const w = await lostUnder(THEIRS, PAYS_4000);
  const staff = await operator("STAFF");
  await logged(staff, "support.refund.review", randomUUID(), {
    movedPaise: 2_700_000,
  });

  const session = { occurrenceId: w.occurrenceId, decision: OURS } as const;
  const shown = await previewSessionDecision(staff, session);
  expect(shown.refundPaise).toBe(0);
  expect(shown.refusal).toContain("₹30,000 in 24 hours");
  await expect(correct(staff, w.occurrenceId, OURS)).rejects.toMatchObject({
    code: "STAFF_DAILY_LIMIT",
  });
});

it("the ruling that already stands moves no pay, so it counts nothing", async () => {
  const w = await lostUnder(THEIRS, PAYS_6000);
  const staff = await operator("STAFF");

  await correct(staff, w.occurrenceId, "HOST_ABSENT");

  expect(await counted(staff)).toBe(0);
});

it.each([
  ["priced at nothing, it would move ₹6,000", PAYS_6000, THEIRS],
  ["priced at ₹4,000, it would move nothing", PAYS_4000, OURS],
] as const)(
  "an admin changes the ruling after the limit was judged, %s: refused with the admin's ruling left standing",
  async (_, price, asked) => {
    const w = await lostUnder(THEIRS, price);
    const staff = await operator("STAFF");
    const admin = await operator("ADMIN");
    let after: unknown;

    await expect(
      correct(staff, w.occurrenceId, asked, async () => {
        await correct(admin, w.occurrenceId, OURS);
        after = await expertBooks(w);
      }),
    ).rejects.toMatchObject({
      code: "DECISION_PRICE_CHANGED",
      httpStatus: 409,
      auditAfter: { reservedPaise: 0 },
    });

    expect(await expertBooks(w)).toEqual(after);
    const { outcome } = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: w.occurrenceId },
    });
    expect(outcome).toBe(OURS);
    // The locks are free again: the same decision, priced as it stands now, is judged by the limit.
    if (price === PAYS_6000) {
      await expect(correct(staff, w.occurrenceId, asked)).rejects.toMatchObject(
        { code: "ADMIN_REQUIRED" },
      );
    }
  },
);

it("₹6,000 whose payout the bank returned moves nothing, so staff may correct it", async () => {
  for (const first of [THEIRS, OURS] as const) {
    const w = await lostUnder(first, PAYS_6000);
    await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
    const before = await expertBooks(w);
    const staff = await operator("STAFF");

    await correct(staff, w.occurrenceId, first === OURS ? THEIRS : OURS);

    expect(await expertBooks(w)).toEqual(before);
    expect(await counted(staff)).toBe(0);
  }
});

it("₹6,000 on its way to the bank: staff are told to wait for the bank, in the dialog too, not to ask an admin", async () => {
  for (const first of [THEIRS, OURS] as const) {
    const w = await lostUnder(first, PAYS_6000, false);
    const later = first === OURS ? THEIRS : OURS;
    const staff = await operator("STAFF");

    await expect(correct(staff, w.occurrenceId, later)).rejects.toMatchObject({
      code: "SESSION_PAY_ON_ITS_WAY",
    });
    const shown = await previewSessionDecision(staff, {
      occurrenceId: w.occurrenceId,
      decision: later,
    });
    expect(shown).toEqual({
      refundPaise: 0,
      refusal: expect.stringContaining("on its way to the bank"),
    });
  }
});
