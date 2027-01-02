/** @vitest-environment node */
/** What each door, retry and message answers on a booking its member pays whole: the member's money, never the ₹0 of its own payment. */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelAs,
  CHARGE,
  endFirst,
  expertOf,
  KINDS,
  learnerOf,
  moveFirst,
  type PaidWhole,
  postCancel,
  PRICE,
  refundRows,
  stateOf,
} from "./harness-member-paid";
import { holdsCalendarSeat } from "../../../lib/appointments/calendar-links";
import { readClassSeries } from "../../../lib/backoffice/class-series-read";
import { readCommittedRefunds } from "../../../lib/backoffice/session-refund-charges";
import { moveClassSessions } from "../../../lib/booking/class-session-move";
import {
  cancelClassSession,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import {
  giveUpMovedSession,
  readSeatMovedSessions,
  seatsWithShareIn,
} from "../../../lib/booking/moved-session-share";
import { seatReleaseSentence } from "../../../lib/events/removal-result";
import {
  type MemberCharge,
  memberPartOf,
  type PaidByMember,
  priceOfMemberPaise,
} from "../../../lib/payments/billing/paid-by-member";
import { pruneSystemEvents } from "../../../lib/observability/system-event-retention";
import { prepareProposedOutcomeNotices } from "../../../lib/booking/outcome-notices";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { readSeatOrder } from "../../../lib/booking/seat-session-refund";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  classSeriesLedgers,
  refundWholeEventPayments,
  stampWholeEventRefundsOwed,
} from "../../../lib/payments/operations/event-refunds";
import prisma from "../../../lib/prisma";
import { getEventAttendeeIds } from "../../../lib/stream/recording-utils";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import {
  previewedCancel,
  shownCancelBody,
} from "../booking/harness-cancel-quote";
import { publishTwentyDaysAhead } from "../booking/harness-release-doors";
import { sessionUser } from "../booking/harness-session";
import { seedCase, seedUser } from "../seed";
import { pay } from "./harness-member-charge";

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
// The words of the emails are what is read here.
vi.mock("../../../lib/email/render", async () =>
  vi.importActual("../../../lib/email/render"),
);
runAsRegisteredPlatform();

const HALF = CHARGE / 2;
/** A class of 4 sessions, and what its member pays for it. */
const SEAT = 4 * CHARGE;
const CANCELLED_HALF =
  "₹659.62 of your extra charge is cancelled, and ₹659.62 is left to pay.";

let admin = "";
beforeEach(async () => {
  admin = (await seedUser("ADMIN")).userId;
});

const byHand = (
  c: Pick<PaidWhole, "parentId">,
  amountPaise: number,
  more: Partial<Parameters<typeof refundBookingPayment>[0]> = {},
) =>
  refundBookingPayment({
    paymentId: c.parentId,
    amountPaise,
    reason: "ops refund: sound was bad",
    initiatedByUserId: admin,
    dedupeKey: `ops:${randomUUID()}`,
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
    ...more,
  });

/** A door's refund of all that is left, which keeps the seat. */
const refundAll = (c: PaidWhole) =>
  refundBookingPayment({
    paymentId: c.parentId,
    reason: "all of it",
    initiatedByUserId: admin,
    dedupeKey: `door:${randomUUID()}`,
    keepSeat: true,
  });

/** The emails to one person, as words. */
const emailsTo = async (userId: string) =>
  (
    await prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId },
      select: { htmlBody: true },
    })
  )
    .map((row) => row.htmlBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))
    .join("\n");

describe("a repeated request", () => {
  it("answers a refund by hand as it answered first, and the money once", async () => {
    const c = await KINDS.consultation(true);
    const dedupeKey = `ops:${randomUUID()}`;
    const first = await byHand(c, 33_333, { dedupeKey });
    const answer = {
      amountRefundedPaise: 33_333,
      status: "PENDING",
      rail: "GATEWAY",
    };
    expect(first).toMatchObject(answer);
    expect(await byHand(c, 33_333, { dedupeKey })).toMatchObject({
      ...answer,
      refundId: first.refundId,
    });
    const settled = await stateOf(c);
    expect(await byHand(c, 33_333, { dedupeKey })).toMatchObject({
      ...answer,
      status: "SUCCEEDED",
    });
    expect(await stateOf(c)).toEqual(settled);
    expect(settled.memberBack).toBe(33_333);
  });
  it("sent twice at the same moment answers the one refund twice", async () => {
    const c = await KINDS.consultation(true);
    const dedupeKey = `ops:${randomUUID()}`;
    const [a, b] = await Promise.all([
      byHand(c, CHARGE, { dedupeKey }),
      byHand(c, CHARGE, { dedupeKey }),
    ]);
    expect(a.refundId).toBe(b.refundId);
    expect(b.amountRefundedPaise).toBe(CHARGE);
    expect((await stateOf(c)).memberBack).toBe(CHARGE);
  });
  it.each([
    [true, { amountRefundedPaise: CHARGE, status: "PENDING", rail: "GATEWAY" }],
    [
      false,
      {
        amountRefundedPaise: 0,
        status: "REFUNDED",
        rail: "GATEWAY",
        unpaidCharge: { cancelledPaise: CHARGE, leftToPayPaise: 0 },
      },
    ],
  ])(
    "of a cancel names the member's money (paid: %s)",
    async (paid, refund) => {
      const c = await KINDS.consultation(paid);
      sessionUser.current = learnerOf(c);
      const body = await shownCancelBody(c.appointmentId);
      const first = await postCancel(c.appointmentId, body);
      expect(first).toMatchObject({ status: 200, body: { refund } });
      expect(await postCancel(c.appointmentId, body)).toMatchObject({
        body: { refund },
      });
    },
  );
});

describe("a share after earlier refunds", () => {
  it("a goodwill refund not sent yet takes nothing off a late cancel", async () => {
    const c = await KINDS.consultation(true);
    await byHand(c, 10_000, { purpose: "GOODWILL" });
    await moveFirst(c, 10);
    expect(await cancelAs(c, learnerOf(c))).toMatchObject({ back: HALF });
    // The goodwill goes out first; a person sends the share that waited behind it.
    expect((await stateOf(c)).memberBack).toBe(10_000);
    const { readOwedAlreadyHeld } =
      await import("../../../lib/backoffice/needs-human");
    expect(
      (await readOwedAlreadyHeld()).find((r) => r.paymentId === c.sideId),
    ).toMatchObject({ amountPaise: HALF });
  });
  it.each(["goodwill first", "goodwill last"])(
    "%s: the cancel shows exactly what it then sends",
    async (order) => {
      const c = await KINDS.consultation(true);
      const steps = [
        () => byHand(c, 20_000, { purpose: "GOODWILL" }),
        () => byHand(c, 30_000),
      ];
      if (order === "goodwill last") steps.reverse();
      for (const step of steps) {
        await step();
        await sweepOwed(c.sideId);
      }
      await moveFirst(c, 10);
      const shown = await cancelAs(c, learnerOf(c));
      const { memberBack } = await stateOf(c);
      expect(memberBack).toBe(50_000 + (shown?.back ?? 0));
      const priced = (await refundRows(c)).map(
        ({ metadata }) =>
          (metadata as { memberPaid: { pricePaise: number } }).memberPaid
            .pricePaise,
      );
      expect(priced[2]).toBe(PRICE / 2);
    },
  );
  it("a class that ends with a session never set asks a person when a refund by hand names no purpose", async () => {
    const c = await KINDS.class(true);
    const last = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: c.appointmentId },
      orderBy: { startsAt: "desc" },
      select: { id: true },
    });
    await prisma.appointmentOccurrence.delete({ where: { id: last.id } });
    await byHand(c, 40_000);
    await sweepOwed(c.sideId);
    const plans = await prisma.$transaction(async (tx) =>
      stampWholeEventRefundsOwed(tx, {
        kind: "class",
        eventId: c.eventId,
        reason: "class completed",
        dedupeKeyPrefix: "class-end",
        basis: "unplaced",
        ledgers: await classSeriesLedgers(c.eventId, tx),
      }),
    );
    expect(plans.get(c.parentId)).toMatchObject({ kind: "parked" });
  });
});

describe("a whole event refunded after an admin cleared its cash", () => {
  const adminRun = (c: PaidWhole, plans?: "stamped") =>
    prisma.$transaction((tx) =>
      stampWholeEventRefundsOwed(tx, {
        kind: "webinar",
        eventId: c.eventId,
        reason: "admin whole-event refund: the host never showed",
        releasedAt: new Date(),
        ...(plans && {
          dedupeKeyPrefix: "admin-event-refund",
          assertPlanned: () => {},
        }),
      }),
    );
  const drive = (c: PaidWhole, plans: Awaited<ReturnType<typeof adminRun>>) =>
    refundWholeEventPayments("webinar", c.eventId, "refund", admin, { plans });

  it("a charge paid since then is not sent: the seat waits for a person, who can send it", async () => {
    const c = await KINDS.webinar(false);
    const plans = await adminRun(c, "stamped");
    await pay({ sideId: c.sideId });
    const summary = await drive(c, plans);
    expect(summary.failures).toMatchObject([{ paymentId: c.parentId }]);
    const { readStuckOwedRefunds } =
      await import("../../../lib/backoffice/needs-human");
    expect(await readStuckOwedRefunds()).toContainEqual(
      expect.objectContaining({
        paymentId: c.parentId,
        message: expect.stringContaining("₹1,319.24"),
      }),
    );
    const { memberBack, owed } = await stateOf(c);
    expect({ memberBack, owed: owed !== null }).toEqual({
      memberBack: 0,
      owed: true,
    });
    await byHand(c, CHARGE);
    expect(await stateOf(c)).toMatchObject({ memberBack: CHARGE, owed: null });
  });
  it("one still unpaid is cancelled, and one paid before it goes back", async () => {
    const unpaid = await KINDS.webinar(false);
    await drive(unpaid, await adminRun(unpaid, "stamped"));
    expect(await stateOf(unpaid)).toMatchObject({ stillAsked: [], owed: null });
    const paid = await KINDS.webinar(true);
    await drive(paid, await adminRun(paid, "stamped"));
    expect(await stateOf(paid)).toMatchObject({ memberBack: CHARGE });
  });
  it("the event clean-up keeps what an admin cleared for a member 401 days ago, which a disputed refund sent later is held to", async () => {
    const correlationId = `member-refund-cleared:admin-event-refund:${randomUUID()}`;
    const cleared = (days: number) =>
      prisma.systemEvent.create({
        data: {
          category: "PAYMENT",
          message: "Database tier cleared cash",
          correlationId,
          createdAt: new Date(Date.now() - days * 24 * HOUR_MS),
        },
      });
    await cleared(420);
    const latest = await cleared(401);

    await pruneSystemEvents({ limit: 500 });

    expect(
      await prisma.systemEvent.findMany({
        where: { correlationId },
        select: { id: true },
      }),
    ).toEqual([{ id: latest.id }]);
  });

  it("the host's own cancel sends a charge paid since then back by itself", async () => {
    const c = await KINDS.webinar(false);
    const plans = await adminRun(c);
    await pay({ sideId: c.sideId });
    expect((await drive(c, plans)).failures).toEqual([]);
    expect(await stateOf(c)).toMatchObject({ memberBack: CHARGE, owed: null });
  });
});

describe("a session the host moved", () => {
  async function moved(paid: boolean) {
    const c = await KINDS.class(paid);
    const { id } = await moveFirst(c, 6 * 24);
    const startsAt = await publishTwentyDaysAhead(
      c.host as Parameters<typeof publishTwentyDaysAhead>[0],
    );
    const hosted = await readHostedClass(c.appointmentId);
    if (!hosted.found) throw new Error("no class");
    await moveClassSessions({
      hosted,
      moves: [{ occurrenceId: id, startsAt }],
      actorUserId: c.host.userId,
    });
    const offer = async () => {
      const order = await readSeatOrder(prisma, c.appointmentId, c.userId);
      const all = await readSeatMovedSessions(prisma, c.appointmentId, order);
      return all.find((s) => s.occurrenceId === id)?.share;
    };
    const giveUp = (shown: Parameters<typeof giveUpMovedSession>[0]["shown"]) =>
      giveUpMovedSession({
        appointmentId: c.appointmentId,
        occurrenceId: id,
        userId: c.userId,
        shown,
      });
    return { c, id, offer, giveUp };
  }
  it("offers, sends and repeats the member's own money", async () => {
    const { c, id, offer, giveUp } = await moved(true);
    expect(await seatsWithShareIn(prisma, c.appointmentId, [id])).toContain(
      c.userId,
    );
    expect(await offer()).toEqual({
      amountPaise: CHARGE,
      credit: false,
      taken: null,
    });
    await expect(
      giveUp({ amountPaise: PRICE, credit: false }),
    ).rejects.toMatchObject({ code: "MOVED_SHARE_CHANGED" });
    const shown = { amountPaise: CHARGE, credit: false };
    const answer = { amountRefundedPaise: CHARGE, status: "PENDING" };
    expect(await giveUp(shown)).toMatchObject(answer);
    expect(await giveUp(shown)).toMatchObject(answer);
    expect(await offer()).toMatchObject({
      amountPaise: CHARGE,
      taken: "pending",
    });
    expect((await stateOf(c)).memberBack).toBe(CHARGE);
    expect(await offer()).toMatchObject({ taken: "refunded" });
  });
  it("takes it off a charge not paid yet, and names only that", async () => {
    const { c, offer, giveUp } = await moved(false);
    const share = { amountPaise: 0, cancelledPaise: CHARGE, credit: false };
    expect(await offer()).toEqual({ ...share, taken: null });
    await expect(
      giveUp({ amountPaise: 0, credit: false }),
    ).rejects.toMatchObject({ code: "MOVED_SHARE_CHANGED" });
    await giveUp(share);
    expect(await offer()).toMatchObject({ ...share, taken: "refunded" });
    expect((await stateOf(c)).stillAsked).toEqual([SEAT - CHARGE]);
  });
});

describe("a member who has not paid is told what they no longer owe", () => {
  it("a webinar cancelled by its host: nothing is left to pay", async () => {
    const c = await KINDS.webinar(false);
    await cancelAs(c, expertOf(c));
    const words = await emailsTo(c.userId);
    expect(words).toContain(
      "You no longer need to pay your extra charge of ₹1,319.24.",
    );
    expect(words).not.toContain("₹0.00");
  });
  it("a class cancelled after one of its 4 sessions: the part that is left is named", async () => {
    const c = await KINDS.class(false);
    await endFirst(c);
    await cancelAs(c, expertOf(c));
    expect(await emailsTo(c.userId)).toContain(
      "₹3,957.72 of your extra charge is cancelled, and ₹1,319.24 is left to pay.",
    );
    expect((await stateOf(c)).stillAsked).toEqual([CHARGE]);
  });
  it("a late cancel: half is cancelled and half is left", async () => {
    const c = await KINDS.consultation(false);
    await moveFirst(c, 10);
    sessionUser.current = learnerOf(c);
    await previewedCancel(c.appointmentId);
    const { body } = await postCancel(
      c.appointmentId,
      await shownCancelBody(c.appointmentId),
    );
    expect(body.refund).toMatchObject({
      amountRefundedPaise: 0,
      unpaidCharge: { cancelledPaise: HALF, leftToPayPaise: HALF },
    });
    const { unpaidChargeLine } =
      await import("../../../lib/appointments/payment-display");
    expect(unpaidChargeLine(body.refund.unpaidCharge)).toBe(CANCELLED_HALF);
  });
  it("a missed session with no make-up: no refund is promised", async () => {
    const c = await KINDS.class(false);
    const { id } = await moveFirst(c, 30);
    const hosted = await readHostedClass(c.appointmentId);
    if (!hosted.found) throw new Error("no class");
    await cancelClassSession(hosted, id, c.host.userId);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: { hostCancelledAt: new Date(Date.now() - 15 * 24 * HOUR_MS) },
    });
    await settleCancelledSessionForOne(id);
    expect((await stateOf(c)).stillAsked).toEqual([SEAT - CHARGE]);
    expect(await emailsTo(c.userId)).not.toContain("₹0.00");
    expect(
      await prisma.notificationOutbox.count({
        where: {
          workflowId: "class-session-refunded",
          recipients: { has: c.userId },
        },
      }),
    ).toBe(0);
  });
  it.each([true, false])(
    "the expert was absent: the notice of the verdict names the member's money only once paid (%s)",
    async (paid) => {
      const c = await KINDS.consultation(paid);
      const { id } = await endFirst(c);
      const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id },
        select: { startsAt: true, endsAt: true },
      });
      const notices = await prepareProposedOutcomeNotices({
        ...session,
        occurrenceId: id,
        appointmentId: c.appointmentId,
        outcome: "HOST_ABSENT",
        outcomeAt: new Date(),
      });
      const verdict = JSON.stringify(
        notices?.bells.filter((bell) => bell.recipients.includes(c.userId)),
      );
      expect(verdict).toContain("session-outcome-proposed");
      expect(verdict.includes("₹1,319.24")).toBe(paid);
      expect(verdict).not.toContain("₹1,180");
    },
  );
  it("removed by the host: the notice names the cancelled charge", async () => {
    const c = await KINDS.webinar(false);
    const left = await leaveEventSeat({
      kind: "webinar",
      eventId: c.eventId,
      userId: c.userId,
      actorUserId: c.host.userId,
      isSelfLeave: false,
    });
    expect(left?.refund).toMatchObject({
      unpaidCharge: { cancelledPaise: CHARGE, leftToPayPaise: 0 },
    });
    const said = (audience: "learner" | "organiser") =>
      seatReleaseSentence(
        { removed: true, refund: left?.refund ?? null },
        audience,
      );
    expect(said("learner")).toBe(
      "You no longer need to pay your extra charge of ₹1,319.24.",
    );
    expect(said("organiser")).toBe(
      "They no longer need to pay their extra charge of ₹1,319.24.",
    );
  });
});

describe("our team", () => {
  it("counts an approved refund not sent yet in the member's limit", async () => {
    const c = await KINDS.consultation(true);
    const { id: caseId } = await seedCase(c.userId, {
      category: "PAYMENT_ISSUE",
      organizationId: c.orgId,
      subjects: [
        { subjectType: "PAYMENT", subjectId: c.parentId, isPrimary: true },
      ],
    });
    await prisma.supportFinancialRecommendation.create({
      data: {
        caseId,
        paymentId: c.parentId,
        amountPaise: 40_000,
        reason: "The sound was bad",
        proposedById: admin,
        clientActionId: randomUUID(),
        decidedById: admin,
        decidedAt: new Date(),
        isApproved: true,
      },
    });
    const { chargesWithMembers } =
      await import("../../../lib/backoffice/session-refund-charges");
    const charges = await prisma.$transaction(async (tx) =>
      chargesWithMembers(
        tx,
        { paymentId: c.parentId, newPaise: 20_000, pays: "owed" },
        await readCommittedRefunds(tx, c.parentId),
        [{ paymentId: c.sideId, paise: 20_000 }],
      ),
    );
    expect(charges[1]).toEqual({
      paymentId: c.sideId,
      newPaise: 20_000,
      priorPaise: 40_000,
    });
  });
  it("a refund held behind a smaller one stays open until the member's money covers it", async () => {
    const c = await KINDS.consultation(true);
    await moveFirst(c, 10);
    const { stampOwedOrHeld } =
      await import("../../../lib/payments/operations/refund-owed");
    const stamp = (amountPaise: number, key: string) =>
      prisma.$transaction((tx) =>
        stampOwedOrHeld(tx, {
          paymentId: c.parentId,
          amountPaise,
          key: `${key}:pay:${c.parentId}`,
          reason: key,
        }),
      );
    await stamp(PRICE / 2, `cancel:${c.appointmentId}`);
    await stamp(PRICE, `no-show:${c.appointmentId}`);
    const { readOwedAlreadyHeld } =
      await import("../../../lib/backoffice/needs-human");
    const row = async () =>
      (await readOwedAlreadyHeld()).find((r) => r.paymentId === c.parentId);
    expect(await row()).toMatchObject({
      amountPaise: CHARGE,
      releasable: false,
    });
    await sweepOwed(c.parentId);
    await sweepOwed(c.sideId);
    expect(await row()).toMatchObject({ amountPaise: HALF, releasable: false });
    await byHand(c, HALF);
    expect((await row())?.amountPaise ?? null).toBeNull();
    expect((await stateOf(c)).memberBack).toBe(CHARGE);
  });
  it("sizes a released seat a person decides in the member's money", async () => {
    const c = await KINDS.class(true);
    await endFirst(c);
    await byHand(c, 40_000);
    await sweepOwed(c.sideId);
    await leaveEventSeat({
      kind: "class",
      eventId: c.eventId,
      userId: c.userId,
      actorUserId: c.host.userId,
      isSelfLeave: false,
    });
    const { readRefundNeedsHuman } =
      await import("../../../lib/backoffice/needs-human");
    const row = (await readRefundNeedsHuman()).find(
      (r) => r.paymentId === c.parentId && r.kind === "seat-share-unrecorded",
    );
    // 3 of its 4 sessions, and the paisa that splitting the rest of the charge rounds up.
    const cap = 3 * CHARGE + 1;
    expect(row).toMatchObject({
      share: {
        refundedPaise: 40_000,
        balancePaise: SEAT - 40_000,
        capPaise: cap,
      },
    });
    const { assertShareRefundFits, readUnrecordedShareRow } =
      await import("../../../lib/backoffice/unrecorded-share");
    const share = await readUnrecordedShareRow(prisma, {
      rowId: row!.id,
      paymentId: c.parentId,
    });
    await assertShareRefundFits(prisma, share, cap);
    await expect(
      assertShareRefundFits(prisma, share, cap + 1),
    ).rejects.toMatchObject({ code: "AMOUNT_OVER_SHARE" });
    await byHand(c, cap, { dedupeKey: share.refundKey });
    expect(await stateOf(c)).toMatchObject({
      memberBack: 40_000 + cap,
    });
  });
  it("a charge not paid that could not be lowered is listed without a refund of ₹0.00", async () => {
    const c = await KINDS.webinar(false);
    await prisma.payment.update({
      where: { id: c.parentId },
      data: {
        refundOwedKey: `cancel:${c.appointmentId}:pay:${c.parentId}`,
        refundOwedPaise: PRICE / 2,
        refundOwedAt: new Date(),
        refundOwedAttempts: 50,
      },
    });
    const { readStuckOwedRefunds } =
      await import("../../../lib/backoffice/needs-human");
    const row = (await readStuckOwedRefunds()).find(
      (r) => r.paymentId === c.parentId,
    );
    expect(row?.message).toContain("They have not paid");
    expect(row?.message).not.toContain("₹0.00");
  });
  it("reads a class seat at its price", async () => {
    const c = await KINDS.class(true);
    const view = await readClassSeries(c.eventId);
    expect(view?.seats).toMatchObject([
      { valuePaise: 4 * PRICE, unitPaise: PRICE },
    ]);
  });
});

describe("what the learner keeps", () => {
  it("the calendar file is theirs until everything went back", async () => {
    const c = await KINDS.webinar(true);
    const holds = () => holdsCalendarSeat(prisma, c.appointmentId, c.userId);
    expect(await holds()).toBe(true);
    await refundAll(c);
    expect(await holds()).toBe(false);
  });
  it("a class's recordings are theirs until everything went back", async () => {
    const c = await KINDS.class(true);
    const listeners = () =>
      getEventAttendeeIds({ id: c.appointmentId, class: { id: c.eventId } });
    expect(await listeners()).toContain(c.userId);
    await refundAll(c);
    expect(await listeners()).not.toContain(c.userId);
  });
});

/** Counts how often the search reads the charges: once for each step, and once to see whether all of it is asked. */
function booking(charges: MemberCharge[], leftPaise: number) {
  const read = { steps: 0 };
  const by: PaidByMember = {
    pricePaise: leftPaise,
    leftPaise,
    get charges() {
      read.steps += 1;
      return charges;
    },
    refunds: [],
    returnedPaise: 0,
  };
  return { by, read };
}
const charge = (
  basePaise: number,
  paid: { refundablePaise: number; goodwillPaise: number } | null,
): MemberCharge => {
  const surchargePaise = Math.floor(basePaise / 10);
  const marginalPaise =
    basePaise + surchargePaise + Math.round((surchargePaise * 18) / 100);
  return {
    basePaise,
    surchargePaise,
    marginalPaise,
    paid: paid && { paymentId: "side", ...paid },
  };
};
const sends = (charges: MemberCharge[], left: number, part: number) =>
  memberPartOf(charges, { beforePaise: left, afterPaise: left - part })
    .refundPaise;

const BASES = [1, 99, 118_000, 9_999_999, 5_000_000_000];
/** What of a charge is still there to give back, and the goodwill on it. */
const STATES: ((marginal: number) => MemberCharge["paid"])[] = [
  () => null,
  (m) => ({ paymentId: "side", refundablePaise: m, goodwillPaise: 0 }),
  (m) => ({
    paymentId: "side",
    refundablePaise: Math.floor(m / 3),
    goodwillPaise: 0,
  }),
  (m) => ({
    paymentId: "side",
    refundablePaise: m - Math.floor(m / 4),
    goodwillPaise: Math.floor(m / 4),
  }),
  () => ({ paymentId: "side", refundablePaise: 0, goodwillPaise: 0 }),
];
const cases = BASES.flatMap((base) =>
  STATES.flatMap((first) =>
    [null, ...STATES].map((second) => ({ base, first, second })),
  ),
);

it("the part of the price behind a figure in the member's money is the smallest that sends at least the figure, found in at most 40 steps", () => {
  for (const { base, first, second } of cases) {
    const whole = charge(base, null);
    const charges = [
      { ...whole, paid: first(whole.marginalPaise) },
      ...(second ? [{ ...whole, paid: second(whole.marginalPaise) }] : []),
    ];
    const left = base * charges.length;
    const most = sends(charges, left, left);
    for (const asked of [1, Math.ceil(most / 7), most - 1, most, most + 5]) {
      if (asked < 1) continue;
      const { by, read } = booking(charges, left);
      const part = priceOfMemberPaise(by, asked);
      expect(read.steps).toBeLessThanOrEqual(40);
      if (asked >= most) {
        expect(part).toBe(left);
        continue;
      }
      expect(sends(charges, left, part)).toBeGreaterThanOrEqual(asked);
      expect(sends(charges, left, part - 1)).toBeLessThan(asked);
    }
  }
});
