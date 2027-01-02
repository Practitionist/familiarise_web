/**
 * A list row's reason line says why a booking ended as its booking page does,
 * for the learner's list and the expert's list, from each reader's real output:
 * a lapsed hold or approval "Payment was not completed in time.", a hold the
 * learner closed with Request again names that. The expert's list also knows a
 * pay-first booking from a request, for a mentorship as for a 1:1.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { readLearnerEvents } from "../../../lib/data/learner-events-read";
import { getExpertAppointments } from "../../../lib/data/expert-appointments";
import { mapLearnerEvents } from "../../../lib/appointments/map-learner";
import { mapExpertAppointments } from "../../../lib/appointments/map-expert";
import { appointmentStatusLine } from "../../../lib/appointments/occurrences";
import { lapseApprovedRequest } from "../../../lib/booking/lapse-approved-request";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
);

import { closeOrderForRequestAgain } from "../../../lib/booking/request-again";

const LAPSED = "Payment was not completed in time.";
const ago = (ms: number) => new Date(Date.now() - ms);

async function seed(shape: {
  kind?: "consultation" | "mentorship";
  status: "PENDING" | "APPROVED_PENDING_PAYMENT" | "EXPIRED";
  bookingSource: "DIRECT_CHECKOUT" | "REQUEST_SUBMITTED";
  payment: "PENDING" | "EXPIRED";
}) {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(4, 13);
  const request = await seedOneToOne(
    shape.kind ?? "consultation",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: shape.status,
      bookingSource: shape.bookingSource,
      isTentative: true,
      payment: { status: shape.payment, expiresAt: ago(60_000) },
    },
  );
  return { host, learner, request };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function expertRowOf(s: Seeded, now: Date) {
  const rows = await getExpertAppointments({
    expertProfileId: s.host.expertProfileId,
    scope: { kind: "personal" },
  });
  return mapExpertAppointments(
    { appointments: rows, expertId: s.host.expertProfileId },
    now,
  ).find((vm) => vm.appointmentId === s.request.appointmentId);
}

async function lines(s: Seeded) {
  const now = new Date();
  const learnerRow = mapLearnerEvents(
    await readLearnerEvents(s.learner.learnerProfileId, {
      kind: "personal",
    }),
    now,
  ).find((vm) => vm.appointmentId === s.request.appointmentId);
  const expertRow = await expertRowOf(s, now);
  return {
    learner: learnerRow && appointmentStatusLine(learnerRow, "learner"),
    expert: expertRow && appointmentStatusLine(expertRow, "expert"),
  };
}

describe("a list row's end reason", () => {
  it.each(["consultation", "mentorship"] as const)(
    "a pay-first %s the sweep closed with no history edge: payment not completed",
    async (kind) => {
      const s = await seed({
        kind,
        status: "EXPIRED",
        bookingSource: "DIRECT_CHECKOUT",
        payment: "EXPIRED",
      });
      expect(await lines(s)).toEqual({ learner: LAPSED, expert: LAPSED });
    },
  );

  it.each(["consultation", "mentorship"] as const)(
    "an unpaid pay-first %s whose order lapsed is never the expert's request to answer",
    async (kind) => {
      const s = await seed({
        kind,
        status: "PENDING",
        bookingSource: "DIRECT_CHECKOUT",
        payment: "PENDING",
      });
      const row = await expertRowOf(s, new Date());
      expect(row).toMatchObject({
        bucket: "cancelled",
        needsActionReason: null,
      });
    },
  );

  it("a lapsed approval: payment not completed", async () => {
    const s = await seed({
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      payment: "PENDING",
    });
    await prisma.$transaction((tx) =>
      lapseApprovedRequest(tx, {
        kind: "consultation",
        id: s.request.consultationId!,
        reason: "PAYMENT_LAPSED",
        actorUserId: null,
      }),
    );
    expect(await lines(s)).toEqual({ learner: LAPSED, expert: LAPSED });
  });

  it("a pay-first hold closed by Request again names the new request", async () => {
    const s = await seed({
      status: "PENDING",
      bookingSource: "DIRECT_CHECKOUT",
      payment: "PENDING",
    });
    await expect(
      closeOrderForRequestAgain({
        appointmentId: s.request.appointmentId,
        userId: s.learner.userId,
      }),
    ).resolves.toEqual({ ok: true, closed: 1 });
    expect(await lines(s)).toEqual({
      learner: "You closed this payment link and requested again.",
      expert: "The learner closed this payment link and requested again.",
    });
  });
});
