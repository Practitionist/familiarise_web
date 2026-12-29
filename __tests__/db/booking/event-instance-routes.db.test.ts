/** Editing and deleting one webinar or class instance through its route, on real Postgres. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { MemberStatus } from "@prisma/client";

import * as classRoute from "../../../app/api/bookings/classes/[classId]/route";
import * as webinarRoute from "../../../app/api/bookings/webinars/[webinarId]/route";
import prisma from "../../../lib/prisma";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { signedIn } from "../harness-signed-in";
import { futureAt, HOUR_MS, seedLearner, seedHost } from "./harness";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);

const signInExpert = (host: { userId: string; expertProfileId: string }) => {
  signedIn.current = {
    id: host.userId,
    role: "USER",
    expertProfileId: host.expertProfileId,
  };
};

const request = (method: string, body?: object) =>
  new NextRequest("http://localhost/x", {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function seedSession(appointmentId: string, expertProfileId: string) {
  const startsAt = futureAt(6, 9);
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId,
      ordinal: 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId,
    },
  });
}

const KINDS = {
  webinar: {
    async seed() {
      const host = await seedHost();
      const plan = await prisma.webinarPlan.create({
        data: {
          title: "Database tier webinar",
          pricePaise: BigInt(50_000),
          expertProfileId: host.expertProfileId,
        },
      });
      const event = await prisma.webinar.create({
        data: { webinarPlanId: plan.id },
      });
      const appointment = await prisma.appointment.create({
        data: { appointmentType: "WEBINAR", webinarId: event.id },
      });
      await seedSession(appointment.id, host.expertProfileId);
      return { host, id: event.id, appointmentId: appointment.id };
    },
    row: (id: string) => prisma.webinar.findUnique({ where: { id } }),
    put: (id: string, body: object) =>
      webinarRoute.PUT(request("PUT", body), {
        params: Promise.resolve({ webinarId: id }),
      }),
    remove: (id: string) =>
      webinarRoute.DELETE(request("DELETE"), {
        params: Promise.resolve({ webinarId: id }),
      }),
  },
  class: {
    async seed() {
      const host = await seedHost();
      const plan = await prisma.classPlan.create({
        data: {
          title: "Database tier class",
          pricePaise: BigInt(50_000),
          totalSessions: 1,
          expertProfileId: host.expertProfileId,
        },
      });
      const event = await prisma.class.create({
        data: { classPlanId: plan.id },
      });
      const appointment = await prisma.appointment.create({
        data: { appointmentType: "CLASS", classId: event.id },
      });
      await seedSession(appointment.id, host.expertProfileId);
      return { host, id: event.id, appointmentId: appointment.id };
    },
    row: (id: string) => prisma.class.findUnique({ where: { id } }),
    put: (id: string, body: object) =>
      classRoute.PUT(request("PUT", body), {
        params: Promise.resolve({ classId: id }),
      }),
    remove: (id: string) =>
      classRoute.DELETE(request("DELETE"), {
        params: Promise.resolve({ classId: id }),
      }),
  },
};

const rowsOf = async (appointmentId: string) => [
  await prisma.appointment.count({ where: { id: appointmentId } }),
  await prisma.appointmentOccurrence.count({ where: { appointmentId } }),
];

describe.each(["webinar", "class"] as const)(
  "the %s instance route",
  (kind) => {
    const event = KINDS[kind];

    it("answers an organisation plan's expert only while they stand there", async () => {
      const e = await event.seed();
      const org = await seedOrgWithExpert(e.host);
      signInExpert(e.host);
      const owned = {
        where: { expertProfileId: e.host.expertProfileId },
        data: { organizationId: org.orgId },
      };
      await prisma.webinarPlan.updateMany(owned);
      await prisma.classPlan.updateMany(owned);
      const standing = (status: MemberStatus) =>
        prisma.orgMembership.update({
          where: { id: org.memberId },
          data: { status },
        });

      for (const status of ["SUSPENDED", "REMOVED"] as const) {
        await standing(status);
        const put = await event.put(e.id, { feedbackSummary: "Late note" });
        expect(put.status).toBe(404);
        expect((await event.remove(e.id)).status).toBe(404);
      }
      expect(await event.row(e.id)).toMatchObject({ feedbackSummary: null });

      await standing("ACTIVE");
      const put = await event.put(e.id, { feedbackSummary: "Went well" });
      expect(put.status).toBe(200);
      expect((await event.remove(e.id)).status).toBe(200);
    });

    it("saves the owner's notes, and refuses a status change or another expert", async () => {
      const e = await event.seed();
      signInExpert(e.host);
      expect(
        (await event.put(e.id, { feedbackSummary: "Went well" })).status,
      ).toBe(200);
      expect(await event.row(e.id)).toMatchObject({
        feedbackSummary: "Went well",
        status: "SCHEDULED",
      });

      expect((await event.put(e.id, { status: "CANCELLED" })).status).toBe(409);
      signInExpert(await seedHost());
      expect((await event.put(e.id, { feedbackSummary: "Taken" })).status).toBe(
        404,
      );
      expect(await event.row(e.id)).toMatchObject({
        feedbackSummary: "Went well",
        status: "SCHEDULED",
      });
    });

    it("deletes an unsold instance with its booking and sessions, once", async () => {
      const e = await event.seed();
      signInExpert(await seedHost());
      expect((await event.remove(e.id)).status).toBe(404);
      expect(await rowsOf(e.appointmentId)).toEqual([1, 1]);

      signInExpert(e.host);
      const responses = await Promise.all([
        event.remove(e.id),
        event.remove(e.id),
      ]);

      expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await event.row(e.id)).toBeNull();
      expect(await rowsOf(e.appointmentId)).toEqual([0, 0]);
    });

    it.each(["a pending payment", "a released seat"])(
      "keeps an instance that has %s",
      async (history) => {
        const e = await event.seed();
        const buyer = await seedLearner();
        if (history === "a released seat") {
          await prisma.appointmentParticipant.create({
            data: {
              appointmentId: e.appointmentId,
              userId: buyer.userId,
              role: "LEARNER",
              status: "CANCELLED",
            },
          });
        } else {
          await prisma.payment.create({
            data: {
              amountPaise: BigInt(50_000),
              originalAmountPaise: BigInt(50_000),
              paymentMethod: "CARD",
              paymentIntent: `order_dbtier_${randomUUID()}`,
              paymentGateway: "RAZORPAY",
              paymentStatus: "PENDING",
              userId: buyer.userId,
              appointmentId: e.appointmentId,
              legs: {
                create: [{ source: "CARD", amountPaise: BigInt(50_000) }],
              },
            },
          });
        }
        signInExpert(e.host);

        const res = await event.remove(e.id);

        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "OFFERING_IN_USE" });
        expect(await event.row(e.id)).not.toBeNull();
        expect(await rowsOf(e.appointmentId)).toEqual([1, 1]);
      },
    );
  },
);

describe("a class's scheduling period", () => {
  it("is stored only when both bounds are sent in order", async () => {
    const e = await KINDS.class.seed();
    signInExpert(e.host);
    const [from, to] = [futureAt(5, 0), futureAt(35, 0)];
    const put = (start: Date, end?: Date) =>
      KINDS.class.put(e.id, {
        schedulingPeriodStartsAt: start,
        schedulingPeriodEndsAt: end,
      });

    expect((await put(from, to)).status).toBe(200);
    expect((await put(to, from)).status).toBe(400);
    expect((await put(to)).status).toBe(400);

    expect(await KINDS.class.row(e.id)).toMatchObject({
      schedulingPeriodStartsAt: from,
      schedulingPeriodEndsAt: to,
    });
  });
});
