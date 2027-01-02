/**
 * "New mentorship" to the expert, on real Postgres: when the plan's first sessions do not all fit their open hours,
 * the one sale notice says how many do and until when a session must be set, counted when the sale is confirmed.
 * The reminders at 12, 24 and 36 hours still follow it, only while no session is set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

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
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({
    trigger: async () => ({ result: { status: "processed" } }),
    triggerBulk: vi.fn(),
  }),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
// react-email's renderer needs ESM dynamic import, which this tier's VM lacks; the row is what is pinned.
vi.mock("../../../lib/email/render", async () => {
  const { renderToStaticMarkup } =
    await vi.importActual<typeof import("react-dom/server")>(
      "react-dom/server",
    );
  return {
    renderEmail: async (element: import("react").ReactElement) => {
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
});

import prisma from "../../../lib/prisma";
import { allocate } from "../../../lib/booking/allocation";
import { handleCheckout } from "../../../lib/payments/checkout";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { expireStaleRequests } from "../../../scripts/appointments/expire-stale-requests";
import { HOUR_MS, type SeededLearner } from "./harness";
import { seedBuyer } from "./harness-host";
import { seedWalletMember } from "./harness-overage";
import { dayStart, plan, range } from "./harness-plan-start";

// An organisation pays only while the platform is registered for GST.
beforeEach(() => vi.stubEnv("PLATFORM_GSTIN", "06AAFCF1234Q1ZN"));
afterEach(() => vi.unstubAllEnvs());

const buy = (
  buyer: SeededLearner,
  planId: string,
  over: {
    acceptedUnplacedSessions?: number;
    organizationId?: string;
    schedulingPeriodStartsAt?: string;
  } = {},
) =>
  handleCheckout(
    {
      appointmentType: "MENTORSHIP",
      planId,
      paymentGateway: "RAZORPAY",
      clientIdempotencyKey: `fits-${randomUUID()}`,
      consumerStateCode: "29",
      ...over,
    },
    buyer.userId,
  );

async function capture(buyer: SeededLearner, planId: string, order: string) {
  const { amountPaise } = await prisma.payment.findUniqueOrThrow({
    where: { paymentIntent: order },
    select: { amountPaise: true },
  });
  await handlePaymentSuccess(
    order,
    {
      appointmentId: "pending",
      userId: buyer.userId,
      appointmentType: "MENTORSHIP",
      planId,
    },
    Number(amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );
}

/** The expert's bells and emails of one kind. */
async function told(expertUserId: string, workflowId: string, email: string) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.findMany({
      where: { recipients: { has: expertUserId }, workflowId },
      select: { payload: true },
    }),
    prisma.emailOutbox.findMany({
      where: { deliveryUserId: expertUserId, emailType: email },
      select: { htmlBody: true },
    }),
  ]);
  return {
    bells: bells.map(({ payload }) => payload as Record<string, unknown>),
    emails: emails.map(({ htmlBody }) => htmlBody),
  };
}
const sale = (expertUserId: string) =>
  told(expertUserId, "appointment-booked", "APPOINTMENT_BOOKED");
/** The reminders by the hour. From 9 in the expert's morning the same job also sends the weekly one, by the same bell. */
const reminder = async (expertUserId: string) => {
  const all = await told(
    expertUserId,
    "new-booking-request",
    "MENTORSHIP_UNSCHEDULED_NUDGE",
  );
  return { ...all, bells: all.bells.filter((bell) => "nudgeHours" in bell) };
};

describe("a mentorship sold with too few open hours", () => {
  it("by card: counted again when the payment lands, in the bell and the email", async () => {
    const { host, planId, close } = await plan([1, 2, 3]);
    const buyer = await seedBuyer();
    const sold = await buy(buyer, planId, { acceptedUnplacedSessions: 17 });
    expect((await sale(host.userId)).bells).toEqual([]);
    // One of the three open hours goes while the buyer pays.
    await close(3);

    await capture(buyer, planId, sold.paymentIntent.id);

    const { bells, emails } = await sale(host.userId);
    expect(bells).toHaveLength(1);
    expect(emails).toHaveLength(1);
    const line =
      /2 of the first 20 sessions fit your open hours\. Open time for 18 more\. If no session is set by .+, the payment is refunded in full\. If some are set, the rest is refunded when the plan ends\./;
    expect(bells[0].shortfallText).toMatch(line);
    expect(emails[0]).toMatch(line);
  }, 60_000);

  it("paid by a sponsor's wallet, which no capture follows: the same line, once", async () => {
    const { host, planId } = await plan([1, 2, 3]);
    const buyer = await seedBuyer();
    const { orgId } = await seedWalletMember(buyer.userId, 10_000_000);
    await prisma.program.updateMany({
      where: { contract: { organizationId: orgId } },
      data: { coveredPlanTypes: [] },
    });
    await buy(buyer, planId, {
      acceptedUnplacedSessions: 17,
      organizationId: orgId,
    });
    const { bells, emails } = await sale(host.userId);
    expect(bells).toHaveLength(1);
    expect(bells[0].shortfallText).toMatch(/^3 of the first 20 sessions fit/);
    expect(emails).toHaveLength(1);
  }, 60_000);

  it("free: the plan is cancelled, nothing is refunded", async () => {
    const { host, planId } = await plan([1, 2, 3], 0);
    await buy(await seedBuyer(), planId, { acceptedUnplacedSessions: 17 });
    const { bells } = await sale(host.userId);
    expect(bells[0].shortfallText).toMatch(
      /Open time for 17 more\. If no session is set by .+, the plan is cancelled\.$/,
    );
  }, 60_000);

  it("says nothing more when every first session fits", async () => {
    const { host, planId } = await plan(range(7, 40));
    const buyer = await seedBuyer();
    const sold = await buy(buyer, planId, {
      schedulingPeriodStartsAt: dayStart(7),
    });
    await capture(buyer, planId, sold.paymentIntent.id);
    const { bells } = await sale(host.userId);
    expect(bells).toHaveLength(1);
    expect(bells[0]).not.toHaveProperty("shortfallText");
  }, 60_000);
});

describe("the reminders after the sale notice", () => {
  async function soldPlan() {
    const made = await plan([1, 2, 3]);
    const buyer = await seedBuyer();
    const sold = await buy(buyer, made.planId, {
      acceptedUnplacedSessions: 17,
    });
    await capture(buyer, made.planId, sold.paymentIntent.id);
    const paidHoursAgo = (hours: number) =>
      prisma.payment.updateMany({
        where: { paymentIntent: sold.paymentIntent.id },
        data: { capturedAt: new Date(Date.now() - hours * HOUR_MS) },
      });
    const { id } = await prisma.mentorship.findFirstOrThrow({
      where: { mentorshipPlanId: made.planId },
      select: { id: true },
    });
    return { expert: made.host.userId, mentorshipId: id, paidHoursAgo };
  }

  it("go out at hours 12, 24 and 36, once each", async () => {
    const { expert, paidHoursAgo } = await soldPlan();
    await paidHoursAgo(11);
    await expireStaleRequests();
    expect(await reminder(expert)).toEqual({ bells: [], emails: [] });
    for (const hours of [13, 25, 37, 47]) {
      await paidHoursAgo(hours);
      await expireStaleRequests();
    }
    const { bells, emails } = await reminder(expert);
    expect(bells.map(({ nudgeHours }) => nudgeHours).sort()).toEqual([
      12, 24, 36,
    ]);
    expect(emails).toHaveLength(3);
  }, 60_000);

  it("stop once a session is set", async () => {
    const { expert, mentorshipId, paidHoursAgo } = await soldPlan();
    expect(
      await allocate({
        eventType: "mentorship",
        eventId: mentorshipId,
        mode: "auto",
        allowPartial: true,
      }),
    ).toMatchObject({ success: true });
    await paidHoursAgo(25);
    await expireStaleRequests();
    expect(await reminder(expert)).toEqual({ bells: [], emails: [] });
  }, 60_000);
});
