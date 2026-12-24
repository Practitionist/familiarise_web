/**
 * A class is cancelled, and a session that had already ended is then judged
 * expert absent or cut short: no make-up can come, so staff decide that
 * session's share for each seat that had it. Real Postgres, through the host's
 * cancel, a ban, the verdict doors, the Refunds queue and its two answers. A
 * ₹8,000 seat, eight ₹1,000 sessions, two ended; the cancel returns ₹6,000.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { NextRequest } from "next/server";
import type { OccurrenceOutcome } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { POST as refundShare } from "../../../app/api/admin/refunds/unrecorded-share/route";
import { POST as closeShare } from "../../../app/api/admin/refunds/unrecorded-share/close/route";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import { expertAbsentRefundKey } from "../../../lib/booking/expert-absent-refund";
import { lockPaymentsTx } from "../../../lib/payments/payouts/payment-hold";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import { pruneSystemEvents } from "../../../lib/observability/system-event-retention";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { untilLockWaiter } from "./harness";
import { hostCancels } from "./harness-class-series.vt";
import { opsAdmin } from "./harness-edges.vt";
import {
  classSeat,
  queueRows,
  realWriterEachTest,
  refundedPaise,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import { payFromWallet } from "./harness-outage-plan";
import { payInCredit } from "./harness-plan-sessions";
import {
  declareIncident,
  sessionHeldDaysAgo,
} from "./harness-release-doors.vt";
import { daysAgo } from "./harness-sold-seats.vt";

await realWriterEachTest();

type Seat = Awaited<ReturnType<typeof classSeat>>;

/** The seat's class with session 2 ended three hours ago and not judged yet, so the cancel counts it as delivered. */
async function endedUnjudged() {
  const seat = await classSeat();
  const session2 = seat.cls.occurrenceIds[1];
  const startsAt = await sessionHeldDaysAgo(session2, 6);
  await prisma.appointmentOccurrence.update({
    where: { id: session2 },
    data: { completionStatus: "SCHEDULED" },
  });
  return { ...seat, session2, startsAt };
}
type World = Awaited<ReturnType<typeof endedUnjudged>>;

const cancels = async (w: World) => {
  expect((await hostCancels(w.host, w.cls.appointmentId)).status).toBe(200);
  await sweepNow(w.paymentId);
};
const hostBanned = async (w: World) => {
  const { failures } = await cancelFutureEngagementsForUser(w.host.userId, {
    initiatedByUserId: opsAdmin.id,
  });
  expect(failures).toEqual([]);
  await sweepNow(w.paymentId);
};
/** Staff rule the session, which attendance had judged held. */
const rules = async (w: World, outcome: OccurrenceOutcome) => {
  await prisma.appointmentOccurrence.updateMany({
    where: { id: w.session2, completionStatus: "SCHEDULED" },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  return overturnSessionOutcome({
    occurrenceId: w.session2,
    outcome,
    actorUserId: opsAdmin.id,
  });
};
/** The attendance verdict, proposed and waiting for its confirmation. */
const judged = (w: World, at = new Date()) =>
  prisma.appointmentOccurrence.update({
    where: { id: w.session2 },
    data: {
      completionStatus: "VOIDED",
      outcome: "CUT_SHORT",
      outcomeAt: at,
      voidedAt: at,
    },
  });

const rowsOf = async (paymentId: string) =>
  (await queueRows(paymentId)).filter(
    (r) => r.kind === "seat-share-unrecorded",
  );
const oneRow = async (paymentId: string) => {
  const rows = await rowsOf(paymentId);
  expect(rows).toHaveLength(1);
  return rows[0];
};
const earningStatus = async (seat: Pick<Seat, "paymentId">) =>
  (
    await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { status: true },
    })
  ).status;
/** The earning's hold date has passed and the release job runs. */
async function releaseJobRuns(seat: Pick<Seat, "paymentId">) {
  await prisma.expertEarnings.updateMany({
    where: { paymentId: seat.paymentId },
    data: { holdUntilAt: new Date(Date.now() - 60_000) },
  });
  await releaseEarningsFromHold();
  return earningStatus(seat);
}

const door = async (
  post: typeof refundShare,
  body: { rowId: string; paymentId: string; amountPaise?: number },
) =>
  (
    await post(
      new NextRequest("https://x.test/api/admin/refunds/unrecorded-share", {
        method: "POST",
        body: JSON.stringify({
          reason: "decided from the recording",
          confirm: "REFUND",
          ...body,
        }),
      }),
      { params: Promise.resolve({}) },
    )
  ).status;

/** Runs the doors at once: each waits on the payment's row in the order given, then the row is let go. */
async function meetOnPayment(
  paymentId: string,
  doors: readonly (() => Promise<unknown>)[],
) {
  let letGo!: () => void;
  const mayGo = new Promise<void>((resolve) => (letGo = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holder = prisma.$transaction(
    async (tx) => {
      await lockPaymentsTx(tx, [paymentId]);
      locked();
      await mayGo;
    },
    { timeout: 25_000, maxWait: 10_000 },
  );
  await isLocked;
  const running: Promise<unknown>[] = [];
  for (const run of doors) {
    running.push(run());
    await untilLockWaiter(10_000, running.length);
  }
  letGo();
  await holder;
  return Promise.all(running);
}

/** The refund a person sent from the session's row, or null. */
const refundUnderRow = (paymentId: string, occurrenceId: string) =>
  prisma.refund.findFirst({
    where: { dedupeKey: expertAbsentRefundKey(occurrenceId, paymentId) },
    select: { id: true },
  });

describe("a session of a cancelled class judged against the expert afterwards", () => {
  it.each([
    [
      "the host's cancel",
      cancels,
      "HOST_ABSENT",
      "expert absent",
      "the expert",
    ],
    ["the host's ban", hostBanned, "CUT_SHORT", "cut short", "staff"],
  ] as const)(
    "after %s, staff rule against the expert: one row asks for ₹1,000, nothing is sent and the earning is held",
    async (_name, ends, outcome, verdict, by) => {
      const w = await endedUnjudged();
      await ends(w);
      await rules(w, outcome);
      await sweepNow(w.paymentId);

      expect(await refundedPaise(w.paymentId)).toBe(UNDELIVERED);
      const row = await oneRow(w.paymentId);
      expect(row).toMatchObject({
        sharePaise: UNIT,
        share: { capPaise: UNIT },
      });
      expect(row.message).toContain(
        `was judged ${verdict} after its class was cancelled on`,
      );
      expect(row.message).toContain(`by ${by}.`);
      expect(row.message).toContain(
        "No attendance is recorded for the expert.",
      );
      expect(await releaseJobRuns(w)).toBe("HELD");
    },
  );

  it.each([
    [
      "an operator",
      (w: World) =>
        prisma.$transaction((tx) =>
          confirmSessionOutcome(tx, {
            occurrenceId: w.session2,
            outcome: "CUT_SHORT",
            actorUserId: opsAdmin.id,
          }),
        ),
    ],
    [
      "the window's close",
      () =>
        confirmClosedOutcomes(
          new Date(Date.now() + 5 * 86_400_000),
          () => false,
        ),
    ],
  ])(
    "an attendance verdict asks only once %s confirms it, and says how long the expert was there",
    async (_name, confirms) => {
      const w = await endedUnjudged();
      await cancels(w);
      await judged(w);
      const { endsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: w.session2 },
        select: { endsAt: true },
      });
      const { id: meetingId } = await prisma.meeting.create({
        data: {
          appointmentOccurrenceId: w.session2,
          streamCallId: `dbtier-${w.session2}`,
          attendanceSettledAt: endsAt,
          endedAt: endsAt,
        },
        select: { id: true },
      });
      const stayed = (userId: string, leftAt: Date) => ({
        meetingId,
        appointmentOccurrenceId: w.session2,
        userId,
        userSessionId: `dbtier-${userId}`,
        joinedAt: w.startsAt,
        leftAt,
      });
      await prisma.meetingPresence.createMany({
        data: [
          stayed(w.host.userId, new Date(w.startsAt.getTime() + 60_000)),
          stayed(w.userId, endsAt),
        ],
      });
      expect(await rowsOf(w.paymentId)).toEqual([]);

      await confirms(w);

      expect((await oneRow(w.paymentId)).message).toContain(
        "The expert was present for 1 of 3 minutes.",
      );
      expect(await refundedPaise(w.paymentId)).toBe(UNDELIVERED);
    },
  );

  it("a refund from the row returns it once, however often it is clicked, and ends the hold", async () => {
    const w = await endedUnjudged();
    await cancels(w);
    await rules(w, "HOST_ABSENT");
    const { paymentId } = w;
    const body = {
      rowId: (await oneRow(paymentId)).id,
      paymentId,
      amountPaise: UNIT,
    };
    expect(await door(refundShare, { ...body, amountPaise: UNIT + 1 })).toBe(
      422,
    );
    expect(await door(refundShare, body)).toBe(200);
    expect(await door(refundShare, body)).toBe(200);

    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED + UNIT);
    expect(await rowsOf(paymentId)).toEqual([]);
    expect(await earningStatus(w)).not.toBe("HELD");
  });

  it("nothing owed sends nothing, ends the hold, and a relabel does not ask again", async () => {
    const w = await endedUnjudged();
    await cancels(w);
    await rules(w, "CUT_SHORT");
    const { paymentId } = w;
    const rowId = (await oneRow(paymentId)).id;
    expect(await door(closeShare, { rowId, paymentId })).toBe(200);
    await rules(w, "HOST_ABSENT");

    expect(await rowsOf(paymentId)).toEqual([]);
    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED);
    expect(await earningStatus(w)).not.toBe("HELD");
  });

  it("staff change the verdict: to the other fault the row says so, to held it is withdrawn, and a third ruling asks again", async () => {
    const w = await endedUnjudged();
    const { paymentId } = w;
    await cancels(w);
    await rules(w, "CUT_SHORT");
    await rules(w, "HOST_ABSENT");
    expect((await oneRow(paymentId)).message).toContain("expert absent");

    await rules(w, "HELD");
    expect(await rowsOf(paymentId)).toEqual([]);
    expect(await earningStatus(w)).not.toBe("HELD");

    await rules(w, "CUT_SHORT");
    expect((await oneRow(paymentId)).message).toContain("cut short");
    expect(await earningStatus(w)).toBe("HELD");
  });

  it.each([
    ["the row still open", null, 0],
    ["₹400 returned from the row", refundShare, 40_000],
    ["nothing owed answered", closeShare, 0],
  ] as const)(
    "a platform problem is then found, with %s: its own refund brings the session to ₹1,000, once",
    async (_name, answer, amountPaise) => {
      const w = await endedUnjudged();
      const { paymentId } = w;
      await cancels(w);
      await rules(w, "CUT_SHORT");
      const { id: rowId } = await oneRow(paymentId);
      if (answer) {
        expect(
          await door(answer, {
            rowId,
            paymentId,
            ...(amountPaise > 0 ? { amountPaise } : {}),
          }),
        ).toBe(200);
      }
      await declareIncident(
        new Date(w.startsAt.getTime() + 60_000),
        new Date(w.startsAt.getTime() + 2 * 60_000),
        w.host.userId,
      );
      await sweepNow(paymentId);

      expect(await refundedPaise(paymentId)).toBe(UNDELIVERED + UNIT);
      expect(await rowsOf(paymentId)).toEqual([]);
      expect(
        await door(refundShare, { rowId, paymentId, amountPaise: 1_000 }),
      ).not.toBe(200);
    },
  );

  it.each([
    ["a staff refund", "first", refundShare],
    ["a staff refund", "second", refundShare],
    ["nothing owed", "first", closeShare],
    ["nothing owed", "second", closeShare],
  ] as const)(
    "%s, %s to reach the payment, meets a platform problem on the same session: it returns ₹1,000 once and the row is closed",
    async (_name, place, answer) => {
      const w = await endedUnjudged();
      const { paymentId } = w;
      await cancels(w);
      await rules(w, "CUT_SHORT");
      const { id: rowId } = await oneRow(paymentId);
      const staff = () =>
        door(answer, {
          rowId,
          paymentId,
          ...(answer === refundShare ? { amountPaise: UNIT } : {}),
        });
      const incident = () =>
        declareIncident(
          new Date(w.startsAt.getTime() + 60_000),
          new Date(w.startsAt.getTime() + 2 * 60_000),
          w.host.userId,
        );
      const doors = place === "first" ? [staff, incident] : [incident, staff];

      await meetOnPayment(paymentId, doors);
      await sweepNow(paymentId);
      await sweepNow(paymentId);

      expect(await refundedPaise(paymentId)).toBe(UNDELIVERED + UNIT);
      expect(await rowsOf(paymentId)).toEqual([]);
      expect(await earningStatus(w)).not.toBe("HELD");
      expect(await staff()).toBe(
        answer === refundShare &&
          (await refundUnderRow(paymentId, w.session2)) === null
          ? 409
          : 200,
      );
      expect(await refundedPaise(paymentId)).toBe(UNDELIVERED + UNIT);
    },
  );

  it("a part of the session already returned comes off the row", async () => {
    const w = await endedUnjudged();
    await prisma.refund.create({
      data: {
        paymentId: w.paymentId,
        amountPaise: BigInt(30_000),
        status: "SUCCEEDED",
        refundId: `rfnd_${w.session2}`,
        dedupeKey: `ops:${w.session2}`,
        paymentGateway: "RAZORPAY",
        metadata: {
          paysSession: {
            key: `occ:${w.session2}:pay:${w.paymentId}`,
            paise: 30_000,
          },
        },
      },
    });
    await cancels(w);
    await rules(w, "HOST_ABSENT");
    expect(await oneRow(w.paymentId)).toMatchObject({
      sharePaise: UNIT - 30_000,
    });
  });

  it("a learner's seat paid from an organisation's wallet asks the same", async () => {
    const w = await endedUnjudged();
    await payFromWallet(w, 8 * UNIT);
    await cancels(w);
    await rules(w, "HOST_ABSENT");
    const row = await oneRow(w.paymentId);
    expect(
      await door(refundShare, {
        rowId: row.id,
        paymentId: w.paymentId,
        amountPaise: UNIT,
      }),
    ).toBe(200);
    expect(await refundedPaise(w.paymentId)).toBe(UNDELIVERED + UNIT);
  });

  it("a seat paid in credit gets its credit item, once, and a held ruling takes it back", async () => {
    const w = await endedUnjudged();
    await payInCredit({
      paymentId: w.paymentId,
      learner: { userId: w.userId },
    });
    const items = () =>
      prisma.systemEvent.count({
        where: {
          correlationId: `partial-credit:${w.paymentId}`,
          context: { path: ["occurrenceId"], equals: w.session2 },
        },
      });
    await cancels(w);
    await rules(w, "CUT_SHORT");
    await rules(w, "HOST_ABSENT");
    expect([await items(), await rowsOf(w.paymentId)]).toEqual([1, []]);
    await rules(w, "HELD");
    expect(await items()).toBe(0);
  });

  it("asks nothing while the class stands: its make-up answers for the session", async () => {
    const w = await endedUnjudged();
    await rules(w, "HOST_ABSENT");
    expect(await rowsOf(w.paymentId)).toEqual([]);
  });

  it("an open row outlives the event purge, and an answered one does not", async () => {
    const w = await endedUnjudged();
    await cancels(w);
    await rules(w, "HOST_ABSENT");
    const { id } = await oneRow(w.paymentId);
    const old = () =>
      prisma.systemEvent.update({
        where: { id },
        data: { createdAt: daysAgo(420) },
      });
    await old();
    await pruneSystemEvents({ limit: 500 });
    expect(await prisma.systemEvent.count({ where: { id } })).toBe(1);
    await door(refundShare, {
      rowId: id,
      paymentId: w.paymentId,
      amountPaise: UNIT,
    });
    await pruneSystemEvents({ limit: 500 });
    expect(await prisma.systemEvent.count({ where: { id } })).toBe(0);
  });
});
