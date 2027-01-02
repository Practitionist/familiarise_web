/**
 * The payout hold of a paid 1:1 through the real reschedule doors: an open
 * proposal leaves the date alone, for the session keeps its time, a confirmed move
 * (auto-confirm, the other side's accept, or the expert placing times over an
 * open request) holds them to the new end plus the hold hours, and a
 * withdrawn, expired or declined one changes nothing. A later date an older
 * build's open move wrote is taken back when that move ends.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import { halfHourStarts, publishEveryHour } from "./harness-host";
import { asReleasedFirst } from "./harness-moves";

const sessionUser = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
  isPrivileged: () => false,
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { POST as respond } from "../../../app/api/appointments/[appointmentId]/reschedule/respond/route";
import { POST as withdraw } from "../../../app/api/appointments/[appointmentId]/reschedule/withdraw/route";
import { expireRescheduleProposals } from "../../../scripts/appointments/expire-reschedule-proposals";
import { allocate } from "../../../lib/booking/allocation";

const DAY_MS = 24 * HOUR_MS;
const HOLD_MS = 48 * HOUR_MS;

const post = (
  handler: typeof reschedule,
  path: string,
  appointmentId: string,
  body?: unknown,
) =>
  handler(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}${path}`,
      {
        method: "POST",
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "Content-Type": "application/json" },
            }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );

/** An hour starting at `at`, as the two half-hour slots the route takes. */
const hourAt = (at: Date) =>
  [0, 1].map((half) => ({
    startsAt: new Date(at.getTime() + half * 30 * 60_000).toISOString(),
    endsAt: new Date(at.getTime() + (half + 1) * 30 * 60_000).toISOString(),
  }));

/** A paid-out earning 90 days old, so no new-expert days ride on the hold. */
async function establish(host: SeededHost) {
  const buyer = await seedLearner();
  const past = new Date(Date.now() - 90 * DAY_MS);
  const earlier = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt: past, endsAt: new Date(past.getTime() + HOUR_MS) },
    {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: earlier.payment!.id,
      grossAmountPaise: BigInt(2_500_000),
      platformFeePaise: BigInt(500_000),
      expertSharePaise: BigInt(2_000_000),
      status: "READY",
      holdUntilAt: past,
      createdAt: past,
    },
  });
}

/** A paid ₹500 consultation 03:30-04:30Z five days out, held to old end + 48 h. */
async function paidBooking() {
  const host = await seedHost();
  await publishEveryHour(host);
  await establish(host);
  const buyer = await seedLearner();
  const oldStart = futureAt(5, 3, 30);
  const oldEnd = new Date(oldStart.getTime() + HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt: oldStart, endsAt: oldEnd },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 50_000 },
    },
  );
  const paymentId = booking.payment!.id;
  const original = new Date(oldEnd.getTime() + HOLD_MS);
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
  });
  const expertEarning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId,
      grossAmountPaise: BigInt(50_000),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(40_000),
      status: "PENDING",
      holdUntilAt: original,
    },
  });
  const orgEarning = await prisma.organizationEarnings.create({
    data: {
      organizationId: org.id,
      paymentId,
      grossAmountPaise: BigInt(50_000),
      platformFeePaise: BigInt(10_000),
      orgSharePaise: BigInt(5_000),
      expertSharePaise: BigInt(35_000),
      status: "PENDING",
      holdUntilAt: original,
    },
  });
  const asBuyer = () => {
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
  };
  const asExpert = () => {
    sessionUser.current = {
      id: host.userId,
      role: "EXPERT",
      learnerProfileId: null,
      expertProfileId: host.expertProfileId,
      name: "Expert",
    };
  };
  const holds = async () => {
    const [ce, oe] = await Promise.all([
      prisma.expertEarnings.findUniqueOrThrow({
        where: { id: expertEarning.id },
        select: { holdUntilAt: true },
      }),
      prisma.organizationEarnings.findUniqueOrThrow({
        where: { id: orgEarning.id },
        select: { holdUntilAt: true },
      }),
    ]);
    return { expert: ce.holdUntilAt, org: oe.holdUntilAt };
  };
  return {
    booking,
    oldEnd,
    original,
    newStart: futureAt(5, 11, 30),
    asBuyer,
    asExpert,
    holds,
  };
}

type Booking = Awaited<ReturnType<typeof paidBooking>>;

const both = (at: Date) => ({ expert: at, org: at });

describe("the earnings hold across a reschedule's endings", () => {
  it("an auto-confirmed move holds to the new end plus 48 hours", async () => {
    const b = await paidBooking();
    b.asBuyer();
    const res = await post(reschedule, "/reschedule", b.booking.appointmentId, {
      proposedSlots: hourAt(b.newStart),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ autoConfirmed: true });
    const newEnd = new Date(b.newStart.getTime() + HOUR_MS);
    expect(await b.holds()).toEqual(both(new Date(newEnd.getTime() + HOLD_MS)));
  });

  it("an open proposal changes no date; the buyer's accept holds to the new end plus 48 hours", async () => {
    const b = await paidBooking();
    b.asExpert();
    const opened = await post(
      reschedule,
      "/reschedule",
      b.booking.appointmentId,
      { proposedSlots: hourAt(b.newStart) },
    );
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ autoConfirmed: false });
    expect(await b.holds()).toEqual(both(b.original));

    b.asBuyer();
    const accepted = await post(
      respond,
      "/reschedule/respond",
      b.booking.appointmentId,
      { action: "accept" },
    );
    expect(accepted.status).toBe(200);
    const newEnd = new Date(b.newStart.getTime() + HOUR_MS);
    expect(await b.holds()).toEqual(both(new Date(newEnd.getTime() + HOLD_MS)));
  });

  it("an 'any time works' request changes no date; the expert's placed time holds to the new end plus 48 hours", async () => {
    const b = await paidBooking();
    b.asBuyer();
    const opened = await post(
      reschedule,
      "/reschedule",
      b.booking.appointmentId,
    );
    expect(opened.status).toBe(200);
    expect(await b.holds()).toEqual(both(b.original));

    const placed = await allocate({
      eventType: "consultation",
      eventId: b.booking.consultationId!,
      mode: "manual",
      slots: halfHourStarts(b.newStart),
    });
    expect(placed).toMatchObject({ success: true });
    const request = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: b.booking.appointmentId },
      select: { status: true },
    });
    expect(request.status).toBe("ACCEPTED");
    const newEnd = new Date(b.newStart.getTime() + HOUR_MS);
    expect(await b.holds()).toEqual(both(new Date(newEnd.getTime() + HOLD_MS)));
  });

  /** Each ending through its real door; answers the HTTP status it got. */
  const endings = {
    withdraw: async (b: Booking) =>
      (await post(withdraw, "/reschedule/withdraw", b.booking.appointmentId))
        .status,
    expire: async (b: Booking) => {
      await prisma.rescheduleRequest.updateMany({
        where: { openForAppointmentId: b.booking.appointmentId },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await expireRescheduleProposals({ maxPerRun: 25 });
      return 200;
    },
    decline: async (b: Booking) => {
      b.asBuyer();
      return (
        await post(respond, "/reschedule/respond", b.booking.appointmentId, {
          action: "decline",
        })
      ).status;
    },
  };

  it.each(
    (Object.keys(endings) as (keyof typeof endings)[]).flatMap((ending) => [
      [ending, "this build"] as const,
      [ending, "an older build"] as const,
    ]),
  )(
    "a proposal that ends by %s, opened by %s, leaves the old end's hold",
    async (ending, build) => {
      const b = await paidBooking();
      b.asExpert();
      const opened = await post(
        reschedule,
        "/reschedule",
        b.booking.appointmentId,
        { proposedSlots: hourAt(b.newStart) },
      );
      expect(opened.status).toBe(200);
      if (build === "an older build") {
        await asReleasedFirst(b.booking.appointmentId);
        const later = new Date(b.oldEnd.getTime() + 7 * DAY_MS + HOLD_MS);
        const where = { paymentId: b.booking.payment!.id };
        await prisma.expertEarnings.updateMany({
          where,
          data: { holdUntilAt: later },
        });
        await prisma.organizationEarnings.updateMany({
          where,
          data: { holdUntilAt: later },
        });
      }

      expect(await endings[ending](b)).toBe(200);
      expect(await b.holds()).toEqual(both(b.original));
    },
  );
});

it("a mentorship's reschedule request leaves a delivered cycle's stamped tranche on its date, open or withdrawn", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const buyer = await seedLearner();
  const startsAt = futureAt(5, 3, 30);
  const booking = await seedOneToOne(
    "mentorship",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 50_000 },
    },
  );
  const deliveredAt = new Date(Date.now() - 2 * DAY_MS);
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: booking.appointmentId,
      ordinal: 2,
      startsAt: deliveredAt,
      endsAt: new Date(deliveredAt.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: host.expertProfileId,
      completionStatus: "COMPLETED",
    },
  });
  // The first cycle's tranche, stamped when that cycle was delivered.
  const stamped = new Date(Date.now() + 5 * DAY_MS);
  const tranche = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: booking.payment!.id,
      grossAmountPaise: BigInt(25_000),
      platformFeePaise: BigInt(5_000),
      expertSharePaise: BigInt(20_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntilAt: stamped,
    },
  });
  const trancheDate = async () =>
    (
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: tranche.id },
        select: { holdUntilAt: true },
      })
    ).holdUntilAt;
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };

  const opened = await post(reschedule, "/reschedule", booking.appointmentId);
  expect(opened.status).toBe(200);
  expect(await trancheDate()).toEqual(stamped);

  const withdrawn = await post(
    withdraw,
    "/reschedule/withdraw",
    booking.appointmentId,
  );
  expect(withdrawn.status).toBe(200);
  expect(await trancheDate()).toEqual(stamped);
});
