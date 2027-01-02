/**
 * The list of people who joined a webinar, for the organisation that hosts it: what each of its
 * roles reads, what a manager may remove and how that is logged, and that everyone else, an
 * organisation that only paid for a seat included, is answered as for an event that is not there.
 * Real routes on real Postgres.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).authAsSessionUser(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
vi.mock("../../../lib/stream/event-channel-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/event-channel-service")
  >("../../../lib/stream/event-channel-service")),
  removeUsersFromEventChannel: vi.fn(async () => ({ failedUserIds: [] })),
}));

import prisma from "../../../lib/prisma";
import {
  handleGroupConductRemoval,
  handleGroupParticipantDelete,
  handleGroupParticipantsGet,
  handleGroupSeatLift,
} from "../../../lib/api/participants/group-participants-route";
import { hostsGroupEvent } from "../../../lib/enterprise/host-roster";
import {
  refundedPaise,
  refundOnRowsEachTest,
} from "../booking/harness-refunds";
import { seedSeatBuyer, seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";
import { seedOrgWithExpert } from "./harness-org";
import { addMember, seedSponsorOrg } from "./harness-sponsor";

refundOnRowsEachTest();

const PRICE = 50_000;

async function seat(
  appointmentId: string,
  intent: string,
  paise: number,
  payerOrgId?: string,
) {
  const { userId } = await seedSeatBuyer();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(paise),
      originalAmountPaise: BigInt(paise),
      paymentMethod: paise > 0 ? "CARD" : "NONE",
      paymentIntent: `${intent}_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      organizationId: payerOrgId,
      isMockPayment: true,
      ...(paise > 0 && {
        legs: {
          create: [
            {
              source: payerOrgId ? "INVOICE_ACCRUAL" : "CARD",
              amountPaise: BigInt(paise),
            },
          ],
        },
      }),
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      organizationId: payerOrgId,
    },
  });
  return { userId, paymentId: payment.id };
}

async function seedWorld() {
  const webinar = await seedWebinar({ capacity: 20, price: PRICE });
  const org = await seedOrgWithExpert(webinar.host);
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { organizationId: org.orgId },
  });
  const sponsor = await seedSponsorOrg();
  const other = await seedOrgWithExpert();
  const member = async (role: "MANAGER" | "SUPPORT" | "MEMBER") =>
    (await addMember(org.orgId, role)).userId;
  return {
    eventId: webinar.webinarId,
    appointmentId: webinar.appointmentId,
    expert: webinar.host,
    orgId: org.orgId,
    sponsorOrgId: sponsor.orgId,
    owner: org.ownerUserId,
    manager: await member("MANAGER"),
    support: await member("SUPPORT"),
    plainMember: await member("MEMBER"),
    sponsorOwner: sponsor.owner.userId,
    otherOwner: other.ownerUserId,
    paid: await seat(webinar.appointmentId, "order_dbtier", PRICE),
    sponsored: await seat(
      webinar.appointmentId,
      "org_invoice",
      PRICE,
      sponsor.orgId,
    ),
    free: await seat(webinar.appointmentId, "free", 0),
  };
}
type World = Awaited<ReturnType<typeof seedWorld>>;

let w: World;
beforeEach(async () => {
  w = await seedWorld();
});

const signIn = (id: string, expertProfileId: string | null = null) => {
  sessionUser.current = { id, role: "USER", expertProfileId };
};
const answerOf = async (response: Response) => ({
  status: response.status,
  text: await response.text(),
});
const send = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/x${query}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

const read = (eventId = w.eventId) =>
  handleGroupParticipantsGet(send("GET"), "webinar", eventId);
const remove = (userId: string, body?: unknown, eventId = w.eventId) =>
  handleGroupParticipantDelete(
    send("DELETE", body, `?userId=${userId}`),
    "webinar",
    eventId,
  );
const removeForConduct = (
  targetUserId: string,
  eventId = w.eventId,
  reason = "DISRUPTIVE",
) =>
  handleGroupConductRemoval(
    send("POST", { targetUserId, reason, note: "Shouted over the expert" }),
    "webinar",
    eventId,
  );
const allowBack = (userId: string, eventId = w.eventId) =>
  handleGroupSeatLift(send("POST", { userId }), "webinar", eventId);

const roster = async () =>
  (await (await read()).json()) as {
    participants: { id: string; name: string; email: string }[];
    removedAttendees: {
      id: string;
      email: string;
      removal: string;
      underReview: boolean;
    }[];
    refundPlaces?: { userId: string; returnedTo: string | null }[];
  };
/** Every whole learner address anywhere in the answer, the event's own copy of the list included. */
const wholeAddressesSent = async () => {
  const learners = await prisma.user.findMany({
    where: { id: { in: [w.paid, w.sponsored, w.free].map((s) => s.userId) } },
    select: { email: true },
  });
  const sent = await (await read()).text();
  return learners.filter(({ email }) => sent.includes(email)).length;
};
const seatOf = (userId: string) =>
  prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: w.appointmentId, userId, role: "LEARNER" },
    select: { status: true, removedByUserId: true },
  });
const logRows = () =>
  prisma.orgAuditLog.findMany({
    where: { organizationId: w.orgId },
    select: {
      action: true,
      category: true,
      description: true,
      details: true,
      actorOrgMembershipId: true,
    },
  });

it("a manager reads everyone who joined, with addresses hidden, no price, and where each refund goes", async () => {
  signIn(w.manager);
  const body = await roster();
  expect(body.participants.map((p) => p.id).sort()).toEqual(
    [w.paid, w.sponsored, w.free].map((s) => s.userId).sort(),
  );
  for (const p of body.participants) {
    expect(p.email).toMatch(/^.\*\*\*@db-tier\.example\.invalid$/);
    expect(p.name).toBe("Database tier learner");
  }
  expect(await wholeAddressesSent()).toBe(0);
  expect(body).not.toHaveProperty("seatPayments");
  expect(JSON.stringify(body)).not.toContain("Database tier sponsor");
  expect(
    Object.fromEntries(
      (body.refundPlaces ?? []).map((p) => [p.userId, p.returnedTo]),
    ),
  ).toEqual({
    [w.paid.userId]: "BANK",
    [w.sponsored.userId]: "ORGANISATION",
    [w.free.userId]: null,
  });
});

it("whole addresses go to the roles that hold the people data key, and to the webinar's own expert", async () => {
  const whole = (emails: string[]) =>
    emails.every((email) => !email.includes("***"));
  const emails = async () => (await roster()).participants.map((p) => p.email);
  signIn(w.owner);
  expect(whole(await emails())).toBe(true);
  expect(await wholeAddressesSent()).toBe(3);
  signIn(w.expert.userId, w.expert.expertProfileId);
  expect(whole(await emails())).toBe(true);

  // Support reads the list to help, and removes nobody, so no refund place is sent.
  signIn(w.support);
  const body = await roster();
  expect(whole(body.participants.map((p) => p.email))).toBe(false);
  expect(await wholeAddressesSent()).toBe(0);
  expect(body).not.toHaveProperty("refundPlaces");
});

it("a sponsor, another organisation and a member without the role learn nothing: each door answers as for a missing event", async () => {
  const missing = randomUUID();
  const target = w.sponsored.userId;
  for (const outsider of [w.sponsorOwner, w.otherOwner, w.plainMember]) {
    signIn(outsider);
    for (const door of [
      (id: string) => read(id),
      (id: string) => remove(target, { reason: "Wrong person" }, id),
      (id: string) => removeForConduct(target, id),
      (id: string) => removeForConduct(target, id, "NOT_A_REASON"),
      (id: string) => allowBack(target, id),
    ]) {
      const answer = await answerOf(await door(w.eventId));
      expect(answer).toEqual(await answerOf(await door(missing)));
      expect([403, 404]).toContain(answer.status);
    }
  }
  expect(await seatOf(target)).toMatchObject({ status: "CONFIRMED" });
  expect(await hostsGroupEvent(prisma, w.orgId, "webinar", w.eventId)).toBe(
    true,
  );
  for (const [orgId, eventId] of [
    [w.sponsorOrgId, w.eventId],
    [w.orgId, missing],
    [w.orgId, "not-an-id"],
  ]) {
    expect(await hostsGroupEvent(prisma, orgId, "webinar", eventId)).toBe(
      false,
    );
  }
});

it("a manager removes with a refund only with a reason, and each removal is one row in the organisation's log", async () => {
  signIn(w.manager);
  const unexplained = await remove(w.paid.userId);
  expect(unexplained.status).toBe(400);
  expect(await unexplained.json()).toMatchObject({ code: "REASON_REQUIRED" });
  expect(await seatOf(w.paid.userId)).toMatchObject({ status: "CONFIRMED" });
  expect(await logRows()).toEqual([]);

  // A paid seat is logged beside its refund; a free one owes none and is logged all the same.
  for (const seatRow of [w.paid, w.free]) {
    const answer = await remove(seatRow.userId, { reason: "Joined twice" });
    expect(await answer.json()).toMatchObject({ removed: true });
  }
  expect(await refundedPaise(w.paid.paymentId)).toBe(PRICE);
  expect(await seatOf(w.paid.userId)).toEqual({
    status: "CANCELLED",
    removedByUserId: w.manager,
  });
  // A second click finds no seat and adds no row.
  await remove(w.paid.userId, { reason: "Joined twice" });
  const { id: membershipId } = await prisma.orgMembership.findFirstOrThrow({
    where: { userId: w.manager, organizationId: w.orgId },
    select: { id: true },
  });
  const rows = await logRows();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row).toMatchObject({
      action: "EVENT_LEARNER_REMOVED",
      category: "MEMBER",
      actorOrgMembershipId: membershipId,
      description: expect.stringMatching(/Reason: Joined twice$/),
      details: { appointmentId: w.appointmentId, conduct: false },
    });
  }
});

it("a removal for conduct is logged, and reads as under review until support decides", async () => {
  signIn(w.manager);
  const answer = await removeForConduct(w.paid.userId);
  expect(await answer.json()).toMatchObject({ removed: true });
  expect(await refundedPaise(w.paid.paymentId)).toBe(0);
  expect(await logRows()).toMatchObject([
    {
      action: "EVENT_LEARNER_REMOVED",
      details: {
        removedUserId: w.paid.userId,
        conduct: true,
        reason: "Disrupting the session",
        note: "Shouted over the expert",
      },
    },
  ]);
  expect((await roster()).removedAttendees).toMatchObject([
    {
      id: w.paid.userId,
      email: expect.stringContaining("***@"),
      removal: "CONDUCT",
      underReview: true,
    },
  ]);

  const { id: caseId } = await prisma.supportCase.findFirstOrThrow({
    where: { appointmentId: w.appointmentId, requesterUserId: w.paid.userId },
    select: { id: true },
  });
  await prisma.supportCaseDecision.create({
    data: {
      caseId,
      decidedById: w.owner,
      clientActionId: randomUUID(),
      outcome: "UPHELD",
      explanation: "The removal stands.",
      appealUntil: new Date(Date.now() + 86_400_000),
    },
  });
  expect((await roster()).removedAttendees).toMatchObject([
    { removal: "CONDUCT", underReview: false },
  ]);
});

it("a manager never lets a removed person back in, and the webinar's own expert still can", async () => {
  signIn(w.manager);
  await remove(w.free.userId, { reason: "Joined twice" });
  expect((await allowBack(w.free.userId)).status).toBe(403);
  expect(await seatOf(w.free.userId)).toMatchObject({
    removedByUserId: w.manager,
  });

  signIn(w.expert.userId, w.expert.expertProfileId);
  // The expert gives no reason, and a removal of theirs is not the organisation's act.
  expect((await remove(w.paid.userId)).status).toBe(200);
  expect((await allowBack(w.paid.userId)).status).toBe(200);
  expect(await logRows()).toHaveLength(1);
});
