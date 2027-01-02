/**
 * Decline is for requests. A paid, confirmed booking someone asked to move,
 * and one an older build put back to PENDING for it, answers 409 on every decline door (detail and list, 1:1 and
 * plan) and nothing moves: no cancel, no refund marker, the proposal stays open.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedLearner, seedHost, seedOneToOne } from "./harness";
import { publishEveryHour } from "./harness-host";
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
import { PATCH as patchConsultation } from "../../../app/api/bookings/consultations/[consultationId]/route";
import { PATCH as patchConsultationList } from "../../../app/api/bookings/consultations/route";
import { PATCH as patchMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/route";
import { PATCH as patchMentorshipList } from "../../../app/api/bookings/mentorships/route";
import {
  countOpenRequestsForCap,
  countRequestsToAnswer,
} from "../../../lib/data/needs-you";
import { countActiveConsultationRequests } from "../../../lib/booking/request-caps";

const hoursAhead = (hours: number) =>
  new Date(Math.ceil((Date.now() + hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(url, {
    method,
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }),
  });

async function movingBooking(
  kind: "consultation" | "mentorship",
  build: "this build" | "an older build" = "an older build",
) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = hoursAhead(24 * 5);
  const booking = await seedOneToOne(
    kind,
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  // "Any time works" for the whole booking.
  const released = await reschedule(
    json(
      `http://localhost/api/appointments/${booking.appointmentId}/reschedule`,
      "POST",
    ),
    { params: Promise.resolve({ appointmentId: booking.appointmentId }) },
  );
  expect(released.status).toBe(200);
  if (build === "an older build") await asReleasedFirst(booking.appointmentId);
  sessionUser.current = {
    id: host.userId,
    role: "EXPERT",
    expertProfileId: host.expertProfileId,
    learnerProfileId: null,
    name: "Host",
  };
  return booking;
}

async function decline(
  kind: "consultation" | "mentorship",
  door: "detail" | "list",
  id: string,
) {
  const base = `http://localhost/api/bookings/${kind}s`;
  if (door === "list") {
    const req = json(base, "PATCH", { id, status: "REJECTED" });
    return kind === "consultation"
      ? patchConsultationList(req)
      : patchMentorshipList(req);
  }
  const req = json(`${base}/${id}`, "PATCH", { status: "REJECTED" });
  return kind === "consultation"
    ? patchConsultation(req, {
        params: Promise.resolve({ consultationId: id }),
      })
    : patchMentorship(req, {
        params: Promise.resolve({ mentorshipId: id }),
      });
}

describe.each([
  ["consultation", "detail"],
  ["consultation", "list"],
  ["mentorship", "detail"],
  ["mentorship", "list"],
] as const)("declining a %s being moved (%s door)", (kind, door) => {
  it.each([
    ["this build", "APPROVED", "SCHEDULED"],
    ["an older build", "PENDING", "RESCHEDULED"],
  ] as const)(
    "answers 409 USE_RESCHEDULE_RESPOND and leaves the move %s opened intact",
    async (build, parent, session) => {
      const booking = await movingBooking(kind, build);
      const id = (booking.consultationId ?? booking.mentorshipId)!;

      const res = await decline(kind, door, id);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("USE_RESCHEDULE_RESPOND");

      const status =
        kind === "consultation"
          ? (
              await prisma.consultation.findUniqueOrThrow({
                where: { id },
                select: { status: true },
              })
            ).status
          : (
              await prisma.mentorship.findUniqueOrThrow({
                where: { id },
                select: { status: true },
              })
            ).status;
      expect(status).toBe(parent);
      const occurrences = await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: booking.appointmentId },
        select: { completionStatus: true, deletedAt: true },
      });
      expect(occurrences).toEqual([
        { completionStatus: session, deletedAt: null },
      ]);
      const open = await prisma.rescheduleRequest.count({
        where: {
          appointmentId: booking.appointmentId,
          status: "PENDING_REVIEW",
        },
      });
      expect(open).toBe(1);
      const refunds = await prisma.refund.count({
        where: { payment: { appointmentId: booking.appointmentId } },
      });
      expect(refunds).toBe(0);
    },
  );
});

describe.each(["consultation", "mentorship"] as const)(
  "approving a %s being moved through the status PATCH",
  (kind) => {
    it("answers 409 USE_RESCHEDULE_RESPOND and leaves the booking intact", async () => {
      const booking = await movingBooking(kind);
      const id = (booking.consultationId ?? booking.mentorshipId)!;
      const base = `http://localhost/api/bookings/${kind}s/${id}`;
      const req = json(base, "PATCH", { status: "APPROVED" });
      const res =
        kind === "consultation"
          ? await patchConsultation(req, {
              params: Promise.resolve({ consultationId: id }),
            })
          : await patchMentorship(req, {
              params: Promise.resolve({ mentorshipId: id }),
            });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("USE_RESCHEDULE_RESPOND");
      const occurrences = await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: booking.appointmentId },
        select: { completionStatus: true, isTentative: true },
      });
      expect(occurrences).toEqual([
        { completionStatus: "RESCHEDULED", isTentative: true },
      ]);
    });
  },
);

describe("a booking an older build left stranded (released, no open proposal)", () => {
  // The proposal lapsed without a restore: the session stays released.
  async function strandedBooking() {
    const booking = await movingBooking("consultation");
    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: {
        status: "EXPIRED",
        openForAppointmentId: null,
        resolvedAt: new Date(),
      },
    });
    return booking;
  }

  it("answers 409 USE_CANCEL_ENDPOINT instead of declining", async () => {
    const booking = await strandedBooking();
    const res = await decline(
      "consultation",
      "detail",
      booking.consultationId!,
    );
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("USE_CANCEL_ENDPOINT");
  });

  it("refuses an approval with PLACE_RELEASED_SESSIONS", async () => {
    const booking = await strandedBooking();
    const id = booking.consultationId!;
    const res = await patchConsultation(
      json(`http://localhost/api/bookings/consultations/${id}`, "PATCH", {
        status: "APPROVED",
      }),
      { params: Promise.resolve({ consultationId: id }) },
    );
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PLACE_RELEASED_SESSIONS");
  });
});

describe("a booking being moved is not a new request", () => {
  async function released(by: "LEARNER" | "EXPERT") {
    const host = await seedHost();
    // An expert's proposed times are checked against their published hours.
    await publishEveryHour(host);
    const buyer = await seedLearner();
    const startsAt = hoursAhead(24 * 5);
    const booking = await seedOneToOne(
      "consultation",
      host,
      buyer,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    sessionUser.current =
      by === "LEARNER"
        ? {
            id: buyer.userId,
            role: "LEARNER",
            learnerProfileId: buyer.learnerProfileId,
            expertProfileId: null,
            name: "Buyer",
          }
        : {
            id: host.userId,
            role: "EXPERT",
            expertProfileId: host.expertProfileId,
            learnerProfileId: null,
            name: "Host",
          };
    // The expert names times (a proposal the client must accept); the
    // client lets the expert choose ("any time works").
    const at = hoursAhead(24 * 6);
    const res = await reschedule(
      json(
        `http://localhost/api/appointments/${booking.appointmentId}/reschedule`,
        "POST",
        by === "EXPERT"
          ? {
              proposedSlots: [0, 1].map((half) => ({
                startsAt: new Date(
                  at.getTime() + half * 30 * 60_000,
                ).toISOString(),
                endsAt: new Date(
                  at.getTime() + (half + 1) * 30 * 60_000,
                ).toISOString(),
              })),
            }
          : undefined,
      ),
      { params: Promise.resolve({ appointmentId: booking.appointmentId }) },
    );
    expect(res.status).toBe(200);
    return { host, buyer };
  }

  it("the expert's own proposal never counts as a request to answer", async () => {
    const { host } = await released("EXPERT");
    expect(
      await countRequestsToAnswer({
        expertProfileId: host.expertProfileId,
      }),
    ).toBe(0);
  });

  it("the client's proposal is still the expert's to answer", async () => {
    const { host } = await released("LEARNER");
    expect(
      await countRequestsToAnswer({
        expertProfileId: host.expertProfileId,
      }),
    ).toBe(1);
  });

  it("neither request cap counts it", async () => {
    const { host, buyer } = await released("LEARNER");
    expect(await countOpenRequestsForCap(host.expertProfileId)).toBe(0);
    expect(
      await countActiveConsultationRequests(prisma, buyer.learnerProfileId),
    ).toBe(0);
  });
});
