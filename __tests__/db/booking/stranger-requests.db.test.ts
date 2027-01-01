/**
 * Every door that takes a consultation or mentorship request's id answers a signed-in stranger as it answers an id
 * that does not exist, on Postgres, and keeps its 403 for someone tied to the request who may not do that.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { POST as remind } from "../../../app/api/bookings/consultations/[consultationId]/remind/route";
import {
  GET as readConsultation,
  PATCH as answerConsultation,
} from "../../../app/api/bookings/consultations/[consultationId]/route";
import { POST as withdraw } from "../../../app/api/bookings/consultations/[consultationId]/withdraw-approval/route";
import { PATCH as declineConsultation } from "../../../app/api/bookings/consultations/route";
import {
  GET as readMentorship,
  PATCH as answerMentorship,
} from "../../../app/api/bookings/mentorships/[mentorshipId]/route";
import { PATCH as declineMentorship } from "../../../app/api/bookings/mentorships/route";
import prisma from "../../../lib/prisma";
import { signedIn } from "../harness-signed-in";
import { learnerSeat } from "../seed";
import { seedOrg } from "../stream/harness-chat";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededHost,
  type SeededLearner,
} from "./harness";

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

type Handler = (
  req: NextRequest,
  ctx: {
    params: Promise<{ consultationId: string; mentorshipId: string }>;
  },
) => Promise<Response>;
type Ask = (id: string) => Promise<{ status: number; body: unknown }>;

/** One door, its request's id in the path and, for a list PATCH, in the body. */
const door =
  (handler: unknown, body?: object): Ask =>
  async (id) => {
    const res = await (handler as Handler)(
      new NextRequest("http://localhost/door", {
        ...(body && {
          method: "PATCH",
          body: JSON.stringify({ id, ...body }),
        }),
      }),
      { params: Promise.resolve({ consultationId: id, mentorshipId: id }) },
    );
    return { status: res.status, body: await res.json() };
  };

const decline = { status: "REJECTED" };
const CONSULTATION_DOORS = [
  ["read", door(readConsultation)],
  ["answer", door(answerConsultation, decline)],
  ["decline from the list", door(declineConsultation, decline)],
  ["remind about the payment", door(remind)],
  ["withdraw the approval", door(withdraw)],
] as const;
const MENTORSHIP_DOORS = [
  ["read", door(readMentorship)],
  ["answer", door(answerMentorship, decline)],
  ["decline from the list", door(declineMentorship, decline)],
] as const;

const signIn = (who: Partial<SeededHost & SeededLearner>) => {
  signedIn.current = {
    id: who.userId ?? "",
    role: "USER",
    expertProfileId: who.expertProfileId,
    learnerProfileId: who.learnerProfileId,
  };
};

/** A member of the organisation, which gives nobody a right over the request. */
async function seedMember(organizationId: string) {
  const member = await seedLearner();
  await prisma.orgMembership.create({
    data: {
      userId: member.userId,
      organizationId,
      role: "MEMBER",
      status: "ACTIVE",
      ...(await learnerSeat(member.userId)),
    },
  });
  return member;
}

/** Nothing of the request moved. */
const statuses = async () => [
  (
    await prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
    })
  ).status,
  (await prisma.mentorship.findUniqueOrThrow({ where: { id: mentorshipId } }))
    .status,
];

let host: SeededHost;
let buyer: SeededLearner;
let stranger: SeededLearner;
let hostingMember: SeededLearner;
let payingMember: SeededLearner;
let consultationId: string;
let mentorshipId: string;

beforeAll(async () => {
  host = await seedHost();
  buyer = await seedLearner();
  stranger = await seedLearner();
  const startsAt = futureAt(6, 10);
  const window = { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  const pending = { status: "PENDING", isTentative: true } as const;
  const consultation = await seedOneToOne(
    "consultation",
    host,
    buyer,
    window,
    pending,
  );
  const mentorship = await seedOneToOne("mentorship", host, buyer, window, {
    ...pending,
  });
  consultationId = consultation.consultationId ?? "";
  mentorshipId = mentorship.mentorshipId ?? "";
  // One organisation owns the plans, another pays for the bookings.
  const hosting = (await seedOrg()).id;
  const paying = (await seedOrg()).id;
  await prisma.consultationPlan.update({
    where: { id: consultation.planId },
    data: { organizationId: hosting },
  });
  await prisma.mentorshipPlan.update({
    where: { id: mentorship.planId },
    data: { organizationId: hosting },
  });
  await prisma.appointment.updateMany({
    where: {
      id: { in: [consultation.appointmentId, mentorship.appointmentId] },
    },
    data: { organizationId: paying },
  });
  hostingMember = await seedMember(hosting);
  payingMember = await seedMember(paying);
});

describe("a stranger", () => {
  it.each(CONSULTATION_DOORS)(
    "%s: a consultation request answers as an unknown id",
    async (_, ask) => {
      signIn(stranger);
      const real = await ask(consultationId);

      expect(real.status).toBe(404);
      expect(real).toEqual(await ask(randomUUID()));
      expect(await statuses()).toEqual(["PENDING", "PENDING"]);
    },
  );

  it.each(MENTORSHIP_DOORS)(
    "%s: a mentorship request answers as an unknown id",
    async (_, ask) => {
      signIn(stranger);
      const real = await ask(mentorshipId);

      expect(real.status).toBe(404);
      expect(real).toEqual(await ask(randomUUID()));
      expect(await statuses()).toEqual(["PENDING", "PENDING"]);
    },
  );
});

describe("someone tied to the request who may not do that keeps the 403", () => {
  it.each([
    ["the learner", () => buyer],
    ["a member of the organisation that owns the plan", () => hostingMember],
    ["a member of the organisation that pays", () => payingMember],
    // On an organisation's plan the named expert acts only as its active expert.
    ["the plan's expert, no longer one of its experts", () => host],
  ])("%s", async (_, who) => {
    signIn(who());
    const answers = await Promise.all([
      ...CONSULTATION_DOORS.slice(1).map(([, ask]) => ask(consultationId)),
      ...MENTORSHIP_DOORS.slice(1).map(([, ask]) => ask(mentorshipId)),
    ]);

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 403));
    expect(await statuses()).toEqual(["PENDING", "PENDING"]);
  });
});
