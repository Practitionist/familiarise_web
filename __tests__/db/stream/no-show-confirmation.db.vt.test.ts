/**
 * A consultant no-show on real Postgres: the detector only proposes it; the
 * window-close pass claims it on strong evidence (at the close, or early on the
 * learner's agreement), cancelling, refunding once and striking once in one
 * claim, and a consultant's dispute leaves no refund and no strike.
 */
import { beforeEach, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import {
  claimNoShowTx,
  readNoShowClaim,
} from "../../../lib/booking/consultant-no-show";
import { IllegalTransitionError } from "../../../lib/enterprise/transitions";
import { readOverlappingOutages } from "../../../lib/booking/outage-windows";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { detectConsultantNoShows } from "../../../scripts/appointments/detect-consultant-no-shows";
import { createOrReuseSupportCase } from "../../../lib/support/case-service";
import { intakeFor } from "../seed";
import { refundOnRowsEachTest } from "../booking/harness-refunds.vt";
import { fakeStream } from "./harness-stream.vt";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import {
  HOUR,
  lockWaiters,
  MIN,
  type Room,
  seedConsultationRoom,
  stay,
  waitFor,
} from "./harness-rooms.vt";

vi.mock(
  "../../../lib/stream-client",
  async () =>
    (
      await vi.importActual<typeof import("./harness-stream.vt")>(
        "./harness-stream.vt",
      )
    ).fakeStreamClient,
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
// @react-email/render needs --experimental-vm-modules under Jest; the static markup is the same tree.
vi.mock("../../../lib/email/render", async () => {
  const { renderToStaticMarkup } =
    await vi.importActual<typeof import("react-dom/server")>(
      "react-dom/server",
    );
  return {
    renderEmail: async (element: import("react").ReactElement) => {
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
});
vi.mock("../../../lib/email", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/email")>(
    "../../../lib/email",
  )),
  sendAppointmentCancelledEmail: vi.fn(async function () {
    return { sent: 0 };
  }),
  sendRefundProcessedEmail: vi.fn(async function () {
    return { sent: 0 };
  }),
}));

refundOnRowsEachTest();
beforeEach(() => fakeStream.reset());

/** A paid hour that ended `endedHoursAgo` ago: the learner waited it out, the consultant never came, every session announced. */
async function seedNoShow(endedHoursAgo = 7): Promise<Room> {
  const room = await seedConsultationRoom(endedHoursAgo, { paid: true });
  fakeStream.calls.set(room.streamCallId, {
    occurrenceId: room.occurrenceId,
    sessions: [
      {
        id: "S",
        live: false,
        stays: [stay(room.learnerId, room.startsAt, 0, 60 * MIN)],
      },
    ],
  });
  await prisma.meeting.update({
    where: { id: room.meetingId },
    data: { lastStreamSessionId: "S", streamReportReadySessionIds: ["S"] },
  });
  return room;
}

/** The detector's run, then the row it proposed. */
async function propose(room: Room) {
  await detectConsultantNoShows();
  return prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: room.occurrenceId },
  });
}

/** What the booking's money and record show: status, refunds keyed to the no-show, strikes. */
async function moneyOf(room: Room) {
  const consultation = await prisma.consultation.findUniqueOrThrow({
    where: { id: room.consultationId! },
    select: {
      status: true,
      consultationPlan: { select: { expertProfileId: true } },
    },
  });
  const refunds = (
    await prisma.refund.findMany({
      where: { paymentId: room.payment!.id },
      select: { dedupeKey: true, amountPaise: true },
    })
  ).map((r) => ({
    dedupeKey: r.dedupeKey,
    amountPaise: Number(r.amountPaise),
  }));
  const strikes = await prisma.systemEvent.count({
    where: {
      correlationId: `expert-reliability:${consultation.consultationPlan.expertProfileId}`,
    },
  });
  const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: room.occurrenceId },
    select: {
      completionStatus: true,
      outcomeConfirmedAt: true,
      deletedAt: true,
    },
  });
  const { refundOwedKey } = await prisma.payment.findUniqueOrThrow({
    where: { id: room.payment!.id },
    select: { refundOwedKey: true },
  });
  return {
    status: consultation.status,
    refunds,
    strikes,
    session,
    refundOwedKey,
  };
}

/** A no-show report on the session, its reason answered at `answeredAt`. */
async function report(
  room: Room,
  userId: string,
  flowReason: string,
  answeredAt: Date,
) {
  const { supportCase } = await createOrReuseSupportCase(
    intakeFor(userId, {
      category: "NO_SHOW",
      appointmentId: room.appointmentId,
      appointmentOccurrenceId: room.occurrenceId,
    }),
  );
  await prisma.supportCase.update({
    where: { id: supportCase.id },
    data: { flowReason, flowReasonAt: answeredAt },
  });
}

it("the detector proposes and moves no money; at the close the pass refunds once and strikes once, and a replay adds nothing", async () => {
  const room = await seedNoShow();
  const proposed = await propose(room);
  expect(proposed).toMatchObject({
    completionStatus: "UNVERIFIED",
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: null,
  });
  expect(await moneyOf(room)).toMatchObject({
    status: "APPROVED",
    refunds: [],
    strikes: 0,
  });

  // Inside the window nothing is claimed.
  await confirmClosedOutcomes(new Date(), () => false);
  expect((await moneyOf(room)).refunds).toEqual([]);

  const afterClose = new Date(proposed.outcomeAt!.getTime() + 49 * HOUR);
  await confirmClosedOutcomes(afterClose, () => false);
  const claimed = await moneyOf(room);
  expect(claimed).toEqual({
    status: "CANCELLED",
    refunds: [
      {
        dedupeKey: `consultant-no-show:${room.payment!.id}`,
        amountPaise: 100_000,
      },
    ],
    strikes: 1,
    session: {
      completionStatus: "CANCELLED",
      outcomeConfirmedAt: afterClose,
      deletedAt: afterClose,
    },
    refundOwedKey: null,
  });

  await confirmClosedOutcomes(
    new Date(afterClose.getTime() + HOUR),
    () => false,
  );
  expect(await moneyOf(room)).toEqual(claimed);
});

it("the claim owes the learner's room access and marks the booking's chat in its own transaction", async () => {
  const room = await seedNoShow(9);
  const proposed = await propose(room);
  await prisma.chatChannelDirtyMark.deleteMany({
    where: { scope: "APPOINTMENT", scopeId: room.appointmentId },
  });

  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );

  expect((await moneyOf(room)).status).toBe("CANCELLED");
  await expect(
    prisma.streamRevocationOutbox.findMany({
      where: { planId: room.appointmentId, userId: room.learnerId },
      select: { kind: true },
    }),
  ).resolves.toEqual([{ kind: "SEAT_ACCESS_REVOKE" }]);
  // The cancel's history row marked the pair's chat for the reconciler.
  await expect(
    prisma.chatChannelDirtyMark.count({
      where: { scope: "APPOINTMENT", scopeId: room.appointmentId },
    }),
  ).resolves.toBeGreaterThan(0);
});

it("the learner's agreement claims a strong proposal before the window closes", async () => {
  const room = await seedNoShow();
  const proposed = await propose(room);
  await report(room, room.learnerId, "provider_no_show", new Date());

  await confirmClosedOutcomes(new Date(), () => false);

  expect(await moneyOf(room)).toMatchObject({
    status: "CANCELLED",
    refunds: [{ dedupeKey: `consultant-no-show:${room.payment!.id}` }],
    strikes: 1,
  });
  expect(proposed.outcomeAt!.getTime()).toBeGreaterThan(Date.now() - HOUR);
});

it("the consultant's dispute leaves no refund and no strike, even after the window closes", async () => {
  const room = await seedNoShow();
  const proposed = await propose(room);
  await report(room, room.hostId, "provider_attended", new Date());

  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );

  expect(await moneyOf(room)).toMatchObject({
    status: "APPROVED",
    refunds: [],
    strikes: 0,
    session: { completionStatus: "UNVERIFIED", outcomeConfirmedAt: null },
  });
});

it("a sibling session parked as nobody joined vetoes the claim in its compare-and-set and at the pass's read: nothing is cancelled, refunded or struck", async () => {
  const room = await seedNoShow(11);
  const proposed = await propose(room);
  // Read while every session is expert-absent; the sibling is parked before the claim writes.
  const claim = await readNoShowClaim(prisma, room.occurrenceId);
  expect(claim).not.toBeNull();
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: room.appointmentId,
      ordinal: 2,
      startsAt: new Date(room.startsAt.getTime() - 24 * HOUR),
      endsAt: new Date(room.endsAt.getTime() - 24 * HOUR),
      isTentative: false,
      expertProfileId: proposed.expertProfileId,
      completionStatus: "UNVERIFIED",
      outcome: "NOBODY_JOINED",
      outcomeAt: proposed.outcomeAt,
    },
  });
  const untouched = {
    status: "APPROVED",
    refunds: [],
    strikes: 0,
    refundOwedKey: null,
    session: { completionStatus: "UNVERIFIED", outcomeConfirmedAt: null },
  };

  await expect(
    prisma.$transaction((tx) =>
      claimNoShowTx(tx, claim!, { now: new Date(), actorUserId: null }),
    ),
  ).rejects.toBeInstanceOf(IllegalTransitionError);
  expect(await moneyOf(room)).toMatchObject(untouched);

  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );
  expect(await moneyOf(room)).toMatchObject(untouched);
});

it("a second proposed session the pass cannot judge strong leaves the whole booking for ops: nothing is cancelled, refunded or struck", async () => {
  const room = await seedNoShow(13);
  const proposed = await propose(room);
  // Expert-absent too, a day earlier, with no room record behind it.
  const sibling = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: room.appointmentId,
      ordinal: 2,
      startsAt: new Date(room.startsAt.getTime() - 24 * HOUR),
      endsAt: new Date(room.endsAt.getTime() - 24 * HOUR),
      isTentative: false,
      expertProfileId: proposed.expertProfileId,
      completionStatus: "UNVERIFIED",
      outcome: "HOST_ABSENT",
      outcomeAt: proposed.outcomeAt,
    },
  });
  expect(await readNoShowClaim(prisma, room.occurrenceId)).toMatchObject({
    occurrenceIds: expect.arrayContaining([room.occurrenceId, sibling.id]),
  });

  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );

  expect(await moneyOf(room)).toMatchObject({
    status: "APPROVED",
    refunds: [],
    strikes: 0,
    refundOwedKey: null,
    session: { completionStatus: "UNVERIFIED", outcomeConfirmedAt: null },
  });
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: sibling.id },
      select: { completionStatus: true, deletedAt: true },
    }),
  ).toMatchObject({ completionStatus: "UNVERIFIED", deletedAt: null });
});

it("a claim whose other proposed session no longer matches its guard rolls back whole: the booking, the strike session and the money are as they were", async () => {
  const room = await seedNoShow(14);
  const proposed = await propose(room);
  // Near the strike session: a day earlier is the early-hours UTC band other suites leave incidents in.
  const sibling = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: room.appointmentId,
      ordinal: 2,
      startsAt: new Date(room.startsAt.getTime() - 2 * HOUR),
      endsAt: new Date(room.endsAt.getTime() - 2 * HOUR),
      isTentative: false,
      expertProfileId: proposed.expertProfileId,
      completionStatus: "UNVERIFIED",
      outcome: "HOST_ABSENT",
      outcomeAt: proposed.outcomeAt,
    },
  });
  const claim = await readNoShowClaim(prisma, room.occurrenceId);
  expect(claim).not.toBeNull();
  // The claim reaches the other session's CAS only when no outage covers its sessions.
  expect(await readOverlappingOutages(prisma, claim!.windows)).toEqual([]);

  await expect(
    prisma.$transaction((tx) =>
      claimNoShowTx(tx, claim!, {
        now: new Date(),
        actorUserId: null,
        // A guard the other session does not meet, as a dispute filed since the read would leave it.
        siblingGuards: [{ id: sibling.id, outcomeConfirmedAt: { not: null } }],
      }),
    ),
  ).rejects.toBeInstanceOf(IllegalTransitionError);

  expect(await moneyOf(room)).toMatchObject({
    status: "APPROVED",
    refunds: [],
    strikes: 0,
    refundOwedKey: null,
    session: {
      completionStatus: "UNVERIFIED",
      outcomeConfirmedAt: null,
      deletedAt: null,
    },
  });
});

it("ops Set outcome expert absent on a disputed proposal cancels, refunds in full once and strikes once, and voids nothing", async () => {
  const room = await seedNoShow(12);
  const proposed = await propose(room);
  // The consultant's dispute keeps the pass from ever claiming it; an operator decides.
  await report(room, room.hostId, "provider_attended", new Date());
  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );
  expect((await moneyOf(room)).status).toBe("APPROVED");

  const result = await overturnSessionOutcome({
    occurrenceId: room.occurrenceId,
    outcome: "HOST_ABSENT",
    actorUserId: room.learnerId,
  });

  expect(result.after).toEqual({
    completionStatus: "CANCELLED",
    outcome: "HOST_ABSENT",
  });
  expect(await moneyOf(room)).toMatchObject({
    status: "CANCELLED",
    refunds: [
      {
        dedupeKey: `consultant-no-show:${room.payment!.id}`,
        amountPaise: 100_000,
      },
    ],
    strikes: 1,
    session: { completionStatus: "CANCELLED" },
    refundOwedKey: null,
  });
  const { voidedAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: room.occurrenceId },
    select: { voidedAt: true },
  });
  expect(voidedAt).toBeNull();
});

it("ops Set outcome expert absent on an unpaid consultation voids the one session with both stamps and one strike, and a repeat adds no strike or refund", async () => {
  const room = await seedConsultationRoom(13);
  await prisma.appointmentOccurrence.update({
    where: { id: room.occurrenceId },
    data: {
      completionStatus: "UNVERIFIED",
      outcome: "INCONCLUSIVE",
      outcomeAt: new Date(),
    },
  });
  const expertAbsent = () =>
    overturnSessionOutcome({
      occurrenceId: room.occurrenceId,
      outcome: "HOST_ABSENT",
      actorUserId: room.learnerId,
    });
  const strikes = async () => {
    const { consultationPlan } = await prisma.consultation.findUniqueOrThrow({
      where: { id: room.consultationId! },
      select: { consultationPlan: { select: { expertProfileId: true } } },
    });
    return prisma.systemEvent.count({
      where: {
        correlationId: `expert-reliability:${consultationPlan.expertProfileId}`,
      },
    });
  };

  expect((await expertAbsent()).after).toEqual({
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
  });

  const voided = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: room.occurrenceId },
    select: {
      completionStatus: true,
      outcome: true,
      voidedAt: true,
      outcomeConfirmedAt: true,
    },
  });
  expect(voided).toMatchObject({
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
  });
  // An operator-written void carries both stamps at the same instant.
  expect(voided.voidedAt).not.toBeNull();
  expect(voided.outcomeConfirmedAt).toEqual(voided.voidedAt);
  expect(await strikes()).toBe(1);
  // The booking stands and nothing is owed: there was no payment.
  expect(
    await prisma.consultation.findUniqueOrThrow({
      where: { id: room.consultationId! },
      select: { status: true },
    }),
  ).toEqual({ status: "APPROVED" });

  await expertAbsent();
  expect(await strikes()).toBe(1);
  expect(
    await prisma.refund.count({
      where: { payment: { appointmentId: room.appointmentId } },
    }),
  ).toBe(0);
});

it("ops Set outcome expert absent on a completed, paid consultation refunds it in full at once under its own key, strikes once, and the day-14 sweep then finds nothing to refund", async () => {
  const room = await seedConsultationRoom(14, { paid: true });
  // The session was written held and the booking auto-completed; the learner then reports the expert never came.
  await prisma.appointmentOccurrence.update({
    where: { id: room.occurrenceId },
    data: {
      completionStatus: "COMPLETED",
      outcome: "HELD",
      outcomeAt: new Date(),
    },
  });
  await prisma.consultation.update({
    where: { id: room.consultationId! },
    data: { status: "COMPLETED" },
  });

  const result = await overturnSessionOutcome({
    occurrenceId: room.occurrenceId,
    outcome: "HOST_ABSENT",
    actorUserId: room.learnerId,
  });

  expect(result.after).toEqual({
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
  });
  const key = `expert-absent:${room.occurrenceId}:pay:${room.payment!.id}`;
  expect(await moneyOf(room)).toMatchObject({
    // Refunded, not cancelled.
    status: "COMPLETED",
    refunds: [{ dedupeKey: key, amountPaise: 100_000 }],
    strikes: 1,
    session: { completionStatus: "VOIDED" },
    refundOwedKey: null,
  });
  const settled = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: room.occurrenceId },
    select: { seatsSettledAt: true },
  });
  expect(settled.seatsSettledAt).not.toBeNull();

  // Fifteen days on, the session is outside the sweep's cohort and no second refund is written.
  const longAgo = new Date(Date.now() - 15 * 24 * HOUR);
  await prisma.appointmentOccurrence.update({
    where: { id: room.occurrenceId },
    data: { voidedAt: longAgo, outcomeConfirmedAt: longAgo },
  });
  expect((await settleCancelledSessionForOne(room.occurrenceId)).scanned).toBe(
    0,
  );
  expect((await moneyOf(room)).refunds).toHaveLength(1);
});

/** A declared incident over the room's booked hour; `removeIncident` clears it and its remedies afterwards so no other suite sees it. */
const declareIncident = (room: Room) =>
  prisma.platformIncident.create({
    data: {
      startsAt: room.startsAt,
      endsAt: room.endsAt,
      reason: "Database tier incident",
    },
  });

/** The incident's remedies first: a remedy restricts its incident's delete. */
async function removeIncident(incidentId: string) {
  await prisma.incidentRemedy.deleteMany({ where: { incidentId } });
  await prisma.platformIncident.delete({ where: { id: incidentId } });
}

it("a claim that waited on the consultation's lock while an incident was declared over the hour cancels, refunds and strikes nothing", async () => {
  const room = await seedNoShow(9);
  const proposed = await propose(room);
  const afterClose = new Date(proposed.outcomeAt!.getTime() + 49 * HOUR);
  let pass: Promise<unknown> | undefined;
  let incidentId: string | undefined;
  try {
    await prisma.$transaction(
      async (tx) => {
        // Something else holds the consultation while the pass judges the proposal strong.
        await tx.$executeRaw`SELECT 1 FROM "Consultation" WHERE id = ${room.consultationId} FOR UPDATE`;
        pass = confirmClosedOutcomes(afterClose, () => false);
        await waitFor(async () => (await lockWaiters()) >= 1);
        // The incident commits on another connection before the lock is released.
        incidentId = (await declareIncident(room)).id;
      },
      { timeout: 20_000 },
    );
    await pass;

    expect(await moneyOf(room)).toMatchObject({
      status: "APPROVED",
      refunds: [],
      strikes: 0,
      refundOwedKey: null,
      session: { completionStatus: "UNVERIFIED", outcomeConfirmedAt: null },
    });
  } finally {
    if (incidentId) {
      await removeIncident(incidentId);
    }
  }
});

it("a claim that committed after its incident was enumerated and settled is still listed for ops on a later pass", async () => {
  const room = await seedNoShow(10);
  const proposed = await propose(room);
  await confirmClosedOutcomes(
    new Date(proposed.outcomeAt!.getTime() + 49 * HOUR),
    () => false,
  );
  expect((await moneyOf(room)).status).toBe("CANCELLED");
  // The incident's pass read no claim and closed; the claim committed after that read.
  const incident = await prisma.platformIncident.update({
    where: { id: (await declareIncident(room)).id },
    data: {
      enumeratedAt: new Date(),
      reportedAt: new Date(),
      settledAt: new Date(),
    },
  });
  try {
    await settlePlatformIncidentForOne(incident.id);
    await settlePlatformIncidentForOne(incident.id);

    const events = await prisma.systemEvent.findMany({
      where: {
        correlationId: `incident-no-show-claim:${incident.id}:${room.occurrenceId}`,
      },
    });
    expect(events).toHaveLength(1);
    const items = await readRefundNeedsHuman();
    expect(
      items.filter(
        (i) =>
          i.kind === "incident-no-show-claim" &&
          i.occurrenceId === room.occurrenceId,
      ),
    ).toHaveLength(1);
  } finally {
    await removeIncident(incident.id);
  }
});
