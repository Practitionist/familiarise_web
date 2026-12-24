/**
 * The buyer hears every decision on their request from the commit that records it: a decline
 * stages one bell and one email whatever the payment state, with a money line true for its
 * rail and no amount, and a free approval stages the booked notice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedDualRole,
  seedHost,
  seedOneToOne,
  type SeededConsultee,
  type SeededHost,
} from "./harness";
import { sessionUser } from "./harness-edges.vt";
import { seedRequest } from "./harness-host";

vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger: vi.fn(), triggerBulk: vi.fn() }),
}));
// Staged rows are the subject; nothing is attempted after the commit.
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
// react-email's renderer needs ESM dynamic import, which this tier's VM lacks.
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
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).chatRevocationMock(),
);

import { PATCH as patchConsultation } from "../../../app/api/bookings/consultations/[consultationId]/route";
import { PATCH as patchSubscription } from "../../../app/api/bookings/subscriptions/[subscriptionId]/route";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { resolveGoHref } from "../../../lib/dashboard/go";

function decide(
  kind: "consultation" | "subscription",
  requestId: string,
  status: "REJECTED" | "APPROVED",
) {
  const path = kind === "consultation" ? "consultations" : "subscriptions";
  const req = new NextRequest(
    `http://localhost/api/bookings/${path}/${requestId}`,
    {
      method: "PATCH",
      body: JSON.stringify({ status }),
      headers: { "Content-Type": "application/json" },
    },
  );
  return kind === "consultation"
    ? patchConsultation(req, {
        params: Promise.resolve({ consultationId: requestId }),
      })
    : patchSubscription(req, {
        params: Promise.resolve({ subscriptionId: requestId }),
      });
}

/** A decision answers with the request's own fields; its staged bells and emails stay on the server. */
async function expectNoNotice(res: Response, keys: string[]) {
  const body = (await res.json()) as object;
  expect(Object.keys(body).sort()).toEqual(keys);
  expect(JSON.stringify(body)).not.toMatch(/<html|htmlBody|"bells"|"emails"/);
}

function actAsHost(host: SeededHost) {
  sessionUser.current = {
    id: host.userId,
    role: "CONSULTANT",
    expertProfileId: host.expertProfileId,
    learnerProfileId: null,
    name: "Host",
  };
}

/** Every bell and email staged for one user on this booking. */
async function noticesFor(userId: string, appointmentId: string) {
  const bells = await prisma.notificationOutbox.findMany({
    where: { recipients: { has: userId } },
    select: { workflowId: true, payload: true },
  });
  const emails = await prisma.emailOutbox.findMany({
    where: { deliveryUserId: userId },
    select: { emailType: true, subject: true, htmlBody: true },
  });
  return {
    bells: bells.filter(
      (b) =>
        (b.payload as { appointmentId?: string }).appointmentId ===
          appointmentId || b.workflowId === "refund-processed",
    ),
    emails,
  };
}

async function request(
  kind: "consultation" | "subscription",
  payment?: { status: "SUCCEEDED" },
) {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const startsAt = futureAt(5, 10);
  const booking = await seedOneToOne(
    kind,
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      bookingSource: payment ? "DIRECT_CHECKOUT" : "REQUEST_SUBMITTED",
      isTentative: true,
      ...(payment ? { payment: { ...payment, expiresAt: null } } : {}),
    },
  );
  const requestId =
    (kind === "consultation" ? booking.consultationId : booking.mentorshipId) ??
    "";
  return { host, buyer, booking, requestId };
}

function declineBell(bells: Array<{ workflowId: string; payload: unknown }>) {
  return bells.filter((b) => b.workflowId === "appointment-cancelled");
}

beforeEach(() => {
  vi.mocked(refundBookingPayment, { deep: true }).mockReset();
});

describe("a declined request", () => {
  it.each(["consultation", "subscription"] as const)(
    "tells the unpaid buyer of a %s once, by bell and email, that nothing was charged",
    async (kind) => {
      const { host, buyer, booking, requestId } = await request(kind);
      actAsHost(host);

      const res = await decide(kind, requestId, "REJECTED");

      expect(res.status).toBe(200);
      await expectNoNotice(res, ["data", "duplicate", "refund"]);
      const { bells, emails } = await noticesFor(
        buyer.userId,
        booking.appointmentId,
      );
      expect(declineBell(bells)).toHaveLength(1);
      expect(declineBell(bells)[0].payload).toMatchObject({
        declined: true,
        moneyText: "You were not charged for this request.",
        dashboardUrl: expect.stringContaining(
          "/dashboard/go/client/appointments",
        ),
      });
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({
        emailType: "APPOINTMENT_CANCELLED",
        subject: "Your booking request was declined",
      });
      expect(emails[0].htmlBody).toContain("You were not charged");
      // The expert who declined is not told their own decision.
      expect(
        declineBell(
          (await noticesFor(host.userId, booking.appointmentId)).bells,
        ),
      ).toHaveLength(0);
    },
  );

  it("says the credits are being returned and quotes no amount", async () => {
    const { host, buyer, booking, requestId } = await request("consultation");
    await prisma.payment.create({
      data: {
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(100_000),
        paymentMethod: "NONE",
        paymentIntent: `free_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: buyer.userId,
        appointmentId: booking.appointmentId,
        isMockPayment: true,
        expiresAt: null,
      },
    });
    actAsHost(host);

    expect((await decide("consultation", requestId, "REJECTED")).status).toBe(
      200,
    );

    const { bells, emails } = await noticesFor(
      buyer.userId,
      booking.appointmentId,
    );
    const [bell] = declineBell(bells);
    const moneyText = (bell.payload as { moneyText: string }).moneyText;
    expect(moneyText).toMatch(/credits/);
    expect(moneyText).not.toMatch(/₹|refund/i);
    expect(emails).toHaveLength(1);
    expect(emails[0].htmlBody).toContain(moneyText);
    expect(emails[0].htmlBody).not.toContain("₹");
  });

  it("sends a gateway-paid buyer one decline notice, and leaves the amount to the refund's receipt", async () => {
    const { host, buyer, booking, requestId } = await request("consultation", {
      status: "SUCCEEDED",
    });
    vi.mocked(refundBookingPayment, { deep: true }).mockResolvedValue({
      refundId: randomUUID(),
      amountRefundedPaise: 100_000,
      rail: "GATEWAY",
      status: "PENDING",
    } as never);
    actAsHost(host);

    expect((await decide("consultation", requestId, "REJECTED")).status).toBe(
      200,
    );

    const { bells, emails } = await noticesFor(
      buyer.userId,
      booking.appointmentId,
    );
    expect(declineBell(bells)).toHaveLength(1);
    // The receipt with the confirmed amount comes from the refund itself, never from the decline.
    expect(bells.filter((b) => b.workflowId === "refund-processed")).toEqual(
      [],
    );
    expect(emails.map((e) => e.emailType)).toEqual(["APPOINTMENT_CANCELLED"]);
    // Only an owed refund exists at commit, so the line promises nothing has started.
    expect(emails[0].htmlBody).toContain(
      "A refund is due and will be processed. We will email you a receipt with the amount once it is confirmed.",
    );
    expect(emails[0].htmlBody).not.toMatch(/started|₹/);
  });

  it("tells an organisation-funded member, in the organisation's scope, and no one else", async () => {
    const { host, buyer, booking, requestId } = await request("consultation");
    const org = await prisma.organization.create({
      data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
    });
    const account = await prisma.billingAccount.create({
      data: {
        ownerOrgId: org.id,
        billingEmail: "billing@acme.test",
        fundingSource: "WALLET",
        walletBalancePaise: BigInt(0),
      },
    });
    await prisma.appointment.update({
      where: { id: booking.appointmentId },
      data: { organizationId: org.id },
    });
    await prisma.payment.create({
      data: {
        amountPaise: BigInt(100_000),
        originalAmountPaise: BigInt(100_000),
        paymentMethod: "NONE",
        paymentIntent: `org_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: buyer.userId,
        appointmentId: booking.appointmentId,
        organizationId: org.id,
        billingAccountId: account.id,
        isMockPayment: true,
        legs: { create: [{ source: "WALLET", amountPaise: BigInt(100_000) }] },
      },
    });
    actAsHost(host);

    expect((await decide("consultation", requestId, "REJECTED")).status).toBe(
      200,
    );

    const staged = await prisma.notificationOutbox.findMany({
      where: { workflowId: "appointment-cancelled" },
      select: { recipients: true, payload: true },
    });
    const ours = staged.filter(
      (row) =>
        (row.payload as { appointmentId?: string }).appointmentId ===
        booking.appointmentId,
    );
    expect(ours).toHaveLength(1);
    expect(ours[0].recipients).toEqual([buyer.userId]);
    expect(ours[0].payload).toMatchObject({
      organizationId: org.id,
      scope: "org",
      moneyText: expect.stringMatching(/organisation's balance/),
      dashboardUrl: expect.stringContaining(
        `/dashboard/organization/${org.id}/appointments`,
      ),
    });
  });
});

describe("a declined request with no session yet", () => {
  it("tells the buyer once with no time, and links a buyer who is also an expert to their client side", async () => {
    const host = await seedHost();
    const buyer = await seedDualRole();
    const { consultationId } = await seedRequest(host, buyer);
    actAsHost(host);

    expect(
      (await decide("consultation", consultationId, "REJECTED")).status,
    ).toBe(200);

    const bells = await prisma.notificationOutbox.findMany({
      where: {
        recipients: { has: buyer.userId },
        workflowId: "appointment-cancelled",
      },
      select: { payload: true },
    });
    const emails = await prisma.emailOutbox.findMany({
      where: { deliveryUserId: buyer.userId },
      select: { emailType: true, entityRef: true, htmlBody: true },
    });
    expect(bells).toHaveLength(1);
    const payload = bells[0].payload as Record<string, string>;
    expect(payload).toMatchObject({
      declined: true,
      moneyText: "You were not charged for this request.",
    });
    expect(payload).not.toHaveProperty("dateTime");
    expect(emails).toEqual([
      expect.objectContaining({
        emailType: "APPOINTMENT_CANCELLED",
        entityRef: `request:${consultationId}`,
      }),
    ]);
    expect(emails[0].htmlBody).not.toContain("for the session on");
    const [, , , facet, ...path] = new URL(payload.dashboardUrl).pathname.split(
      "/",
    );
    expect(
      resolveGoHref(facet, path, {
        role: "USER",
        expertProfileId: buyer.expertProfileId,
        learnerProfileId: buyer.learnerProfileId,
      }),
    ).toBe(`/dashboard/consultee/${buyer.learnerProfileId}/appointments`);
    // The expert who declined hears nothing of their own decision.
    expect(
      await prisma.notificationOutbox.count({
        where: {
          recipients: { has: host.userId },
          workflowId: "appointment-cancelled",
        },
      }),
    ).toBe(0);
  });
});

describe("a free request the expert approves", () => {
  async function freeRequest(): Promise<{
    host: SeededHost;
    buyer: SeededConsultee;
    appointmentId: string;
    consultationId: string;
  }> {
    const { host, buyer, booking, requestId } = await request("consultation");
    await prisma.consultationPlan.update({
      where: { id: booking.planId },
      data: { pricePaise: BigInt(0) },
    });
    return {
      host,
      buyer,
      appointmentId: booking.appointmentId,
      consultationId: requestId,
    };
  }

  it("stages the booked notice for the buyer in the approval commit", async () => {
    const { host, buyer, appointmentId, consultationId } = await freeRequest();
    actAsHost(host);

    const res = await decide("consultation", consultationId, "APPROVED");

    expect(res.status).toBe(200);
    await expectNoNotice(res, ["data", "duplicate", "refund"]);
    const { bells, emails } = await noticesFor(buyer.userId, appointmentId);
    expect(bells.map((b) => b.workflowId)).toEqual(["appointment-booked"]);
    expect(emails.map((e) => e.emailType)).toEqual(["APPOINTMENT_BOOKED"]);
  });
});
