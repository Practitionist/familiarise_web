/**
 * An expert hears that a mentorship of theirs can't be bought for want of free time, once and then at most once a
 * week, by bell and email, when a buyer meets that refusal at the review step or at checkout. On Postgres, through
 * both routes, with the email really rendered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers.js", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);

/** Fails every render while set. */
const rendering = vi.hoisted(() => ({ fails: false }));
vi.mock("../../../lib/email/render", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/email/render")
  >("../../../lib/email/render");
  return {
    ...actual,
    renderEmail: (...args: Parameters<typeof actual.renderEmail>) =>
      rendering.fails
        ? Promise.reject(new Error("This email does not render"))
        : actual.renderEmail(...args),
  };
});

import { GET as feasibility } from "../../../app/api/plans/mentorships/[mentorshipPlanId]/feasibility/route";
import { POST as checkout } from "../../../app/api/checkout/route";
import prisma from "../../../lib/prisma";
import { signedIn } from "../harness-signed-in";
import { type SeededLearner } from "./harness";
import { postCheckout } from "./harness-checkout-route";
import { seedBuyer } from "./harness-host";
import { days, dayStart, plan, range } from "./harness-plan-start";

const DAY_MS = 86_400_000;
type Offer = Awaited<ReturnType<typeof plan>>;

const signIn = (
  user: { userId: string; learnerProfileId?: string },
  role: "USER" | "ADMIN" = "USER",
) => {
  signedIn.current = {
    id: user.userId,
    role,
    learnerProfileId: user.learnerProfileId,
  };
};
afterEach(() => {
  signedIn.current = null;
  rendering.fails = false;
});

/** The review step's read, as the signed-in user. */
async function review(planId: string, query = "") {
  const res = await feasibility(
    new NextRequest(
      `http://localhost/api/plans/mentorships/${planId}/feasibility${query}`,
    ),
    { params: Promise.resolve({ mentorshipPlanId: planId }) },
  );
  return { status: res.status, body: await res.json() };
}

async function pay(buyer: SeededLearner, planId: string, startsAt?: string) {
  signIn(buyer);
  const res = await postCheckout(checkout, {
    appointmentType: "MENTORSHIP",
    planId,
    paymentGateway: "RAZORPAY",
    clientIdempotencyKey: `full-${randomUUID()}`,
    consumerStateCode: "29",
    schedulingPeriodStartsAt: startsAt ?? new Date().toISOString(),
  });
  return { status: res.status, body: await res.json() };
}

/** What the expert was told, oldest first. */
const told = async (offer: Offer) =>
  (
    await prisma.notificationOutbox.findMany({
      where: { recipients: { has: offer.host.userId } },
      orderBy: { createdAt: "asc" },
      select: { recipients: true, payload: true },
    })
  ).map(({ recipients, payload }) => {
    expect(recipients).toEqual([offer.host.userId]);
    return payload;
  });

/** The emails of the same notices. */
const mailed = async (offer: Offer) => {
  const { email } = await prisma.user.findUniqueOrThrow({
    where: { id: offer.host.userId },
  });
  return prisma.emailOutbox.findMany({
    where: { recipient: email, emailType: "MENTORSHIP_NO_FREE_TIME" },
    select: { subject: true, htmlBody: true },
  });
};
const SENTENCE =
  "Your ₹7,500 mentorship “Five a week” can't be bought, because you have no free time for its 1-hour sessions in the next 90 days.";

const message = {
  title: "A mentorship of yours can't be bought",
  content: `${SENTENCE} Add hours.`,
  linkUrl: expect.stringMatching(/\/dashboard\/go\/expert\/availability$/),
  organizationId: null,
  scope: "personal",
};

describe("an expert with no free time in the next 90 days", () => {
  let offer: Offer;
  beforeEach(async () => {
    offer = await plan([]);
  });

  it("is told once, by the first buyer who meets the refusal at review or at checkout", async () => {
    const [first, second] = [await seedBuyer(), await seedBuyer()];
    signIn(first);
    expect((await review(offer.planId)).body.noFreeTime).toMatch(
      /^This expert has no free time in the next 90 days\./,
    );
    expect(await told(offer)).toEqual([expect.objectContaining(message)]);
    const [email] = await mailed(offer);
    expect(email.subject).toBe(message.title);
    const text = email.htmlBody
      .replace(/<[^>]+>/g, " ")
      .replaceAll("&#x27;", "'");
    expect(text).toContain(SENTENCE);
    expect(text).toContain("Add hours");
    expect(email.htmlBody).toContain("/dashboard/go/expert/availability");

    expect(await pay(second, offer.planId)).toMatchObject({
      status: 409,
      body: { code: "EXPERT_NO_FREE_TIME" },
    });
    // Another full plan of the same expert waits for the same hours.
    const other = await prisma.mentorshipPlan.create({
      data: {
        title: "Two a week",
        pricePaise: BigInt(0),
        expertProfileId: offer.host.expertProfileId,
        sessionsPerWeek: 2,
        durationInMonths: 1,
        sessionDurationInHours: 1,
        totalSessions: 8,
      },
    });
    expect((await review(other.id)).body.noFreeTime).toBeTruthy();
    expect(await told(offer)).toHaveLength(1);
    expect(await mailed(offer)).toHaveLength(1);
  }, 30_000);

  it("is told once when two buyers meet it at the same moment", async () => {
    const [first, second] = [await seedBuyer(), await seedBuyer()];
    signIn(first);
    await Promise.all([
      review(offer.planId),
      review(offer.planId),
      pay(second, offer.planId),
    ]);
    expect(await told(offer)).toHaveLength(1);
    expect(await mailed(offer)).toHaveLength(1);
  }, 30_000);

  it("is told again after a week, also when the hours were added and filled up in between", async () => {
    const buyer = await seedBuyer();
    signIn(buyer);
    await review(offer.planId);
    await offer.open(range(1, 60));
    expect((await review(offer.planId)).body.noFreeTime).toBeNull();
    for (const day of range(1, 60)) await offer.close(day);
    await review(offer.planId);
    expect(await told(offer)).toHaveLength(1);

    const claim = { userId: offer.host.userId, scope: "plan.no-free-time" };
    const { expiresAt } = await prisma.idempotencyRecord.findFirstOrThrow({
      where: claim,
    });
    expect(Math.round((expiresAt.getTime() - Date.now()) / DAY_MS)).toBe(7);
    await prisma.idempotencyRecord.updateMany({
      where: claim,
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await Promise.all([review(offer.planId), review(offer.planId)]);
    expect(await told(offer)).toHaveLength(2);
    expect(await mailed(offer)).toHaveLength(2);
  }, 60_000);

  it("still gets the bell when the email does not render", async () => {
    rendering.fails = true;
    signIn(await seedBuyer());
    expect((await review(offer.planId)).status).toBe(200);
    expect(await told(offer)).toHaveLength(1);
    expect(await mailed(offer)).toEqual([]);
  }, 30_000);

  it("gets the bell alone with email, or with booking notices, switched off", async () => {
    for (const off of [
      { emailEnabled: false },
      { appointmentReminders: false },
    ]) {
      const quiet = await plan([]);
      await prisma.notificationPreference.create({
        data: { userId: quiet.host.userId, ...off },
      });
      signIn(await seedBuyer());
      await review(quiet.planId);
      expect(await told(quiet)).toHaveLength(1);
      expect(await mailed(quiet)).toEqual([]);
    }
  }, 30_000);

  it("is never told the buyer's name, or that there was one", async () => {
    const buyer = await seedBuyer();
    const { name } = await prisma.user.findUniqueOrThrow({
      where: { id: buyer.userId },
    });
    await pay(buyer, offer.planId);
    const notices = [...(await told(offer)), ...(await mailed(offer))];
    expect(notices).toHaveLength(2);
    for (const notice of notices) {
      expect(JSON.stringify(notice)).not.toContain(buyer.userId);
      expect(JSON.stringify(notice)).not.toContain(name);
      expect(JSON.stringify(notice)).not.toMatch(/buyer|learner|someone/i);
    }
  }, 30_000);

  it.each<[string, (offer: Offer) => Promise<unknown>]>([
    ["the expert looks at their own page", async ({ host }) => signIn(host)],
    ["staff look at it", async () => signIn(await seedBuyer(), "ADMIN")],
    [
      "nobody is signed in",
      async () => {
        signedIn.current = null;
      },
    ],
    [
      "the expert has paused new bookings",
      async ({ host }) => {
        await prisma.expertProfile.update({
          where: { id: host.expertProfileId },
          data: { isAcceptingRequests: false },
        });
        signIn(await seedBuyer());
      },
    ],
    [
      "the expert is at their client limit",
      async ({ host, planId }) => {
        await prisma.expertProfile.update({
          where: { id: host.expertProfileId },
          data: { maxActivePlanClients: 1 },
        });
        const client = await seedBuyer();
        await prisma.mentorship.create({
          data: {
            mentorshipPlanId: planId,
            requestedById: client.learnerProfileId,
            status: "APPROVED",
            schedulingPeriodStartsAt: new Date(),
            schedulingPeriodEndsAt: new Date(days[7]),
            planEndsAt: new Date(days[28]),
            sessionsTotal: 0,
          },
        });
        signIn(client);
      },
    ],
  ])(
    "is not told when %s",
    async (_when, arrange) => {
      await arrange(offer);
      await review(offer.planId);
      expect(await told(offer)).toEqual([]);
      expect(await mailed(offer)).toEqual([]);
    },
    30_000,
  );
});

it("short gaps don't help a long session: a free 90-minute plan says which length has no time", async () => {
  const offer = await plan(range(1, 89), 0);
  await offer.edit({ sessionDurationInHours: 1.5 });
  signIn(await seedBuyer());
  await review(offer.planId);
  expect(await told(offer)).toEqual([
    expect.objectContaining({
      content:
        "Your free mentorship “Five a week” can't be bought, because you have no free time for its 90-minute sessions in the next 90 days. Add hours.",
    }),
  ]);
}, 30_000);

it("an expert with time before the start asked for is not told: an earlier start can be bought", async () => {
  const offer = await plan(range(1, 20));
  const buyer = await seedBuyer();
  signIn(buyer);
  expect(
    (await review(offer.planId, `?startsAt=${dayStart(40)}`)).body.noFreeTime,
  ).toMatch(/Pick an earlier start date\.$/);
  expect(await pay(buyer, offer.planId, dayStart(40))).toMatchObject({
    body: { code: "EXPERT_NO_FREE_TIME" },
  });
  expect(await told(offer)).toEqual([]);
}, 30_000);
