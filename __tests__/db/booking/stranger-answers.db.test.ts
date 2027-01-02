/**
 * Every door that takes an appointment id answers a signed-in stranger as it answers an id that does not exist,
 * on Postgres, and keeps its 403 for someone tied to the booking who may not do that.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { GET as materials } from "../../../app/api/appointments/[appointmentId]/materials/route";
import { GET as preview } from "../../../app/api/appointments/[appointmentId]/cancel/preview/route";
import { POST as cancel } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { GET as endEarly } from "../../../app/api/appointments/[appointmentId]/end-early/route";
import { POST as extraSession } from "../../../app/api/appointments/[appointmentId]/extra-sessions/route";
import { GET as feedback } from "../../../app/api/appointments/[appointmentId]/feedback/route";
import { POST as cancelSession } from "../../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/cancel/route";
import { POST as drop } from "../../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop/route";
import { POST as giveUp } from "../../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/give-up/route";
import { POST as returnSession } from "../../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/return/route";
import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { GET as detail } from "../../../app/api/appointments/[appointmentId]/route";
import { GET as supportThread } from "../../../app/api/appointments/[appointmentId]/support/route";
import prisma from "../../../lib/prisma";
import { signedIn } from "../harness-signed-in";
import { seedLearner } from "./harness";
import { classWithSeat } from "./harness-class-pay";
import { acceptedCoInstructor } from "./harness-class-series";
import { seedLivePlan } from "./harness-plan-sessions";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
);

type Booking = { appointmentId: string; occurrenceId: string };
type Handler = (
  req: NextRequest,
  ctx: { params: Promise<Booking> },
) => Promise<Response>;

const ask = async (
  door: unknown,
  at: Booking,
  { query = "", body }: { query?: string; body?: object } = {},
) => {
  const res = await (door as Handler)(
    new NextRequest(`http://localhost/door${query}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(at) },
  );
  return { status: res.status, body: await res.json() };
};

const nowhere = (): Booking => ({
  appointmentId: randomUUID(),
  occurrenceId: randomUUID(),
});

let cls: Booking & { orgId: string; coHostUserId: string };
let plan: Booking & { expertUserId: string };
let stranger: Awaited<ReturnType<typeof seedLearner>>;

const signIn = (userId: string, learnerProfileId?: string) => {
  signedIn.current = { id: userId, role: "USER", learnerProfileId };
};

beforeAll(async () => {
  const sold = await classWithSeat();
  const coHost = await acceptedCoInstructor(sold.cls.classId);
  cls = {
    appointmentId: sold.cls.appointmentId,
    occurrenceId: sold.cls.occurrenceIds[1],
    orgId: sold.orgId,
    coHostUserId: coHost.userId,
  };
  const day = 86_400_000;
  const live = await seedLivePlan([
    new Date(Date.now() + 3 * day),
    new Date(Date.now() + 10 * day),
  ]);
  plan = {
    appointmentId: live.appointmentId,
    occurrenceId: live.occurrenceIds[0],
    expertUserId: live.host.userId,
  };
  // A frozen booking: its dispute is the last thing a stranger may hear of.
  await prisma.dispute.create({
    data: {
      paymentId: live.paymentId,
      amountPaise: BigInt(600_000),
      reason: "chargeback",
      status: "UNDER_REVIEW",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  stranger = await seedLearner();
});

describe("a stranger", () => {
  it.each([
    ["booking detail", detail, {}],
    ["materials", materials, {}],
    ["feedback", feedback, {}],
    ["support", supportThread, {}],
    ["cancel", cancel, { body: {} }],
    ["cancel preview", preview, {}],
    ["leave-my-seat preview", preview, { query: "?scope=seat" }],
    ["reschedule", reschedule, { body: {} }],
    ["end a class early", endEarly, {}],
    ["cancel one class session", cancelSession, { body: {} }],
    ["give up a class session", giveUp, { body: {} }],
    ["add an extra session", extraSession, { body: {} }],
  ] as const)("%s: a class answers as an unknown id", async (_, door, how) => {
    signIn(stranger.userId, stranger.learnerProfileId);
    const real = await ask(door, cls, how);

    expect(real.status).toBe(404);
    expect(real).toEqual(await ask(door, nowhere(), how));
  });

  it.each([
    ["booking detail", detail, {}],
    ["cancel", cancel, { body: {} }],
    ["cancel preview", preview, {}],
    ["reschedule", reschedule, { body: {} }],
    ["add an extra session", extraSession, { body: {} }],
    ["drop a session", drop, { body: { acceptsStrike: true } }],
    ["return a session", returnSession, { body: {} }],
  ] as const)(
    "%s: a mentorship under a payment dispute answers as an unknown id",
    async (_, door, how) => {
      signIn(stranger.userId, stranger.learnerProfileId);
      const real = await ask(door, plan, how);

      expect(real.status).toBe(404);
      expect(real).toEqual(await ask(door, nowhere(), how));
    },
  );
});

describe("someone tied to the booking who may not do that keeps the 403", () => {
  it("a co-host and a member of the host organisation cannot cancel the class", async () => {
    const member = await seedLearner();
    await prisma.orgMembership.create({
      data: {
        userId: member.userId,
        organizationId: cls.orgId,
        role: "SUPPORT",
        status: "SUSPENDED",
      },
    });
    for (const userId of [cls.coHostUserId, member.userId]) {
      signIn(userId);
      expect((await ask(cancel, cls, { body: {} })).status).toBe(403);
      expect((await ask(preview, cls)).status).toBe(403);
    }
  });

  it("a member of an organisation that paid for one seat cannot cancel the class", async () => {
    const [attendee, member] = [await seedLearner(), await seedLearner()];
    const payer = await prisma.organization.create({
      data: { name: "Paying org", slug: `db-tier-${randomUUID()}` },
    });
    await prisma.orgMembership.create({
      data: {
        userId: member.userId,
        organizationId: payer.id,
        role: "SUPPORT",
        status: "ACTIVE",
      },
    });
    await prisma.payment.create({
      data: {
        userId: attendee.userId,
        appointmentId: cls.appointmentId,
        organizationId: payer.id,
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(0),
        paymentMethod: "NONE",
        paymentIntent: `org_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "FAILED",
      },
    });
    signIn(member.userId);
    expect((await ask(cancel, cls, { body: {} })).status).toBe(403);
  });

  it("the plan's expert cannot return a session for the learner", async () => {
    signIn(plan.expertUserId);
    expect((await ask(returnSession, plan, { body: {} })).status).toBe(403);
  });
});
