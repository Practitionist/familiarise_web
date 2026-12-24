/**
 * A decline waits for the buyer's own live checkout, like an approval: on
 * both request doors, rejecting a direct checkout still being paid answers
 * 409 CHECKOUT_IN_PROGRESS and leaves the booking untouched.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";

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

import { PATCH as patchConsultation } from "../../../app/api/bookings/consultations/[consultationId]/route";
import { PATCH as patchSubscription } from "../../../app/api/bookings/subscriptions/[subscriptionId]/route";

const patch = (url: string) =>
  new NextRequest(url, {
    method: "PATCH",
    body: JSON.stringify({ status: "REJECTED" }),
    headers: { "Content-Type": "application/json" },
  });

describe.each(["consultation", "subscription"] as const)(
  "rejecting a %s while its buyer is paying",
  (kind) => {
    it("answers 409 CHECKOUT_IN_PROGRESS and changes nothing", async () => {
      const host = await seedHost();
      const buyer = await seedConsultee();
      const startsAt = futureAt(4, 10);
      const booking = await seedOneToOne(
        kind,
        host,
        buyer,
        { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
        {
          status: "PENDING",
          bookingSource: "DIRECT_CHECKOUT",
          isTentative: true,
          payment: {
            status: "PENDING",
            expiresAt: new Date(Date.now() + 20 * 60_000),
          },
        },
      );
      sessionUser.current = {
        id: host.userId,
        role: "CONSULTANT",
        expertProfileId: host.expertProfileId,
        learnerProfileId: null,
        name: "Host",
      };

      const res =
        kind === "consultation"
          ? await patchConsultation(
              patch(
                `http://localhost/api/bookings/consultations/${booking.consultationId}`,
              ),
              {
                params: Promise.resolve({
                  consultationId: booking.consultationId ?? "",
                }),
              },
            )
          : await patchSubscription(
              patch(
                `http://localhost/api/bookings/subscriptions/${booking.mentorshipId}`,
              ),
              {
                params: Promise.resolve({
                  subscriptionId: booking.mentorshipId ?? "",
                }),
              },
            );

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CHECKOUT_IN_PROGRESS");
      const status =
        kind === "consultation"
          ? (
              await prisma.consultation.findUniqueOrThrow({
                where: { id: booking.consultationId ?? "" },
                select: { status: true },
              })
            ).status
          : (
              await prisma.mentorship.findUniqueOrThrow({
                where: { id: booking.mentorshipId ?? "" },
                select: { status: true },
              })
            ).status;
      expect(status).toBe("PENDING");
    });
  },
);
