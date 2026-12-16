/**
 * @jest-environment node
 */

/**
 * #1703 D2 — the 24 h pay-link and its half-window reminder, both passes of
 * `scripts/payments/cleanup-abandoned-payments.ts`:
 *   - the reminder fires once (the EmailOutbox row it staged is the guard),
 *     never after payment, never after expiry;
 *   - the 24 h expiry tells the consultee the link lapsed.
 * The 48 h PENDING expiry's notice is pinned beside its sweep in
 * request-hold-hygiene.test.ts.
 */

jest.mock("../../lib/prisma", () => {
  const tx = {
    payment: { findUnique: jest.fn(), updateMany: jest.fn() },
    appointmentOccurrence: {
      updateManyAndReturn: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    // #1775 — the lapse core re-reads the live wrapper inside the tx.
    appointment: { updateMany: jest.fn(), findFirst: jest.fn() },
    appointmentParticipant: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    consultation: { findUnique: jest.fn(), updateMany: jest.fn() },
    // #1732 — the lapsed-link cohort now reads subscriptions too.
    mentorship: { findUnique: jest.fn(), updateMany: jest.fn() },
    bookingStatusHistory: { create: jest.fn() },
    bookingUtilization: { findUnique: jest.fn(async () => null) },
  };
  const client = {
    ...tx,
    appointment: { ...tx.appointment, findMany: jest.fn() },
    consultation: { ...tx.consultation, findMany: jest.fn() },
    mentorship: { ...tx.mentorship, findMany: jest.fn() },
    emailOutbox: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    __tx: tx,
  };
  return { __esModule: true, default: client };
});
jest.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: jest.fn(),
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  // #1861 L2 — the sweep expires only an order proven to hold no payment.
  cancelRazorpayOrder: jest.fn().mockResolvedValue("no_live_payment"),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: jest.fn(
    jest.requireActual("../fixtures/lock-mocks").runWithLease,
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
}));
const mockSendPaymentLinkEmail = jest.fn();
jest.mock("../../lib/email", () => ({
  PAYMENT_LINK_REMINDER_EMAIL_TYPE: "PAYMENT_LINK_REMINDER",
  sendPaymentLinkEmail: (...a: unknown[]) =>
    mockSendPaymentLinkEmail(...(a as [])),
}));
const mockNotifyExpired = jest.fn();
jest.mock("../../lib/booking/expiry-notices", () => ({
  PAY_LINK_LAPSED_REASON: "lapsed",
  notifyConsulteeRequestExpired: (...a: unknown[]) =>
    mockNotifyExpired(...(a as [])),
}));

import prisma from "../../lib/prisma";
import {
  cleanupAbandonedPayments,
  cleanupExpiredApprovalPendingPayments,
  remindApprovalPaymentsDue,
} from "../../scripts/payments/cleanup-abandoned-payments";
import { APPROVAL_PAYMENT_EXPIRATION_MS } from "../../lib/payments/constants";

const db = prisma as unknown as {
  appointment: { findMany: jest.Mock };
  consultation: { findMany: jest.Mock };
  mentorship: { findMany: jest.Mock };
  emailOutbox: { findMany: jest.Mock };
  __tx: {
    payment: { findUnique: jest.Mock; updateMany: jest.Mock };
    appointmentOccurrence: {
      updateManyAndReturn: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
    appointment: { updateMany: jest.Mock };
    consultation: { findUnique: jest.Mock; updateMany: jest.Mock };
    mentorship: { findUnique: jest.Mock; updateMany: jest.Mock };
    bookingStatusHistory: { create: jest.Mock };
  };
};
const tx = db.__tx;

const inSixHours = new Date(Date.now() + 6 * 60 * 60 * 1000);
const consultee = { id: "u_consultee", name: "Sam", email: "sam@x.test" };
const consultantUser = { user: { name: "Olivia" } };

function reminderCandidate(id = "cons_1", ageMs = 0) {
  return {
    id,
    updatedAt: new Date(Date.now() - ageMs),
    pendingPaymentUrl: "https://pay/1",
    requestedBy: { user: consultee },
    consultationPlan: { expertProfile: consultantUser },
    appointment: {
      payments: [
        {
          id: `pay_${id}`,
          amountPaise: 5000,
          currency: "INR",
          expiresAt: inSixHours,
        },
      ],
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  db.mentorship.findMany.mockResolvedValue([]);
  db.appointment.findMany.mockResolvedValue([]);
  db.emailOutbox.findMany.mockResolvedValue([]);
  tx.payment.findUnique.mockResolvedValue({
    paymentStatus: "PENDING",
    expiresAt: inSixHours,
  });
  mockSendPaymentLinkEmail.mockResolvedValue({ success: true, staged: true });
});
afterEach(() => jest.restoreAllMocks());

describe("pay-link window", () => {
  it("is 24 hours", () => {
    expect(APPROVAL_PAYMENT_EXPIRATION_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("remindApprovalPaymentsDue", () => {
  it("sends the reminder variant once, keyed on the payment", async () => {
    db.consultation.findMany.mockResolvedValue([reminderCandidate()]);
    const first = await remindApprovalPaymentsDue();
    expect(first.cleanedCount).toBe(1);
    expect(mockSendPaymentLinkEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "sam@x.test",
        paymentId: "pay_cons_1",
        reminder: true,
        expiresAt: inSixHours,
      }),
    );

    // The staged row is the guard: the next run finds it and stays quiet.
    db.emailOutbox.findMany.mockResolvedValue([
      { entityRef: "payment:pay_cons_1" },
    ]);
    const second = await remindApprovalPaymentsDue();
    expect(second.skippedCount).toBe(1);
    expect(mockSendPaymentLinkEmail).toHaveBeenCalledTimes(1);
  });

  it("filters Consultation only on fields its model declares", async () => {
    db.consultation.findMany.mockResolvedValue([]);
    await remindApprovalPaymentsDue();
    const { where } = db.consultation.findMany.mock.calls[0][0];
    expect(where).not.toHaveProperty("deletedAt");
    expect(where.appointment).toMatchObject({ deletedAt: null });
    expect(db.mentorship.findMany.mock.calls[0][0].where).toMatchObject({
      deletedAt: null,
    });
  });

  it("a send with no guard row is an error, not a reminder", async () => {
    db.consultation.findMany.mockResolvedValue([reminderCandidate()]);
    mockSendPaymentLinkEmail.mockResolvedValueOnce({
      success: true,
      staged: false,
    });
    const result = await remindApprovalPaymentsDue();
    expect(result.cleanedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(result.errors[0]).toMatch(/without its guard row/);
  });

  it("bounds each bite by one limit across both kinds, oldest first, and a later bite takes the rest", async () => {
    // Each read honours the run's seen-id exclusion, as the database does.
    const unseen =
      <T extends { id: string }>(rows: T[]) =>
      async (args: { where: { id?: { notIn: string[] } } }) =>
        rows.filter((row) => !(args.where.id?.notIn ?? []).includes(row.id));
    db.consultation.findMany.mockImplementation(
      unseen([
        reminderCandidate("cons_new", 1000),
        reminderCandidate("cons_old", 3000),
      ]),
    );
    db.mentorship.findMany.mockImplementation(
      unseen([
        {
          ...reminderCandidate("sub_mid", 2000),
          mentorshipPlan: { expertProfile: consultantUser },
        },
      ]),
    );
    const result = await remindApprovalPaymentsDue({ limit: 2 });
    expect(result.totalProcessed).toBe(3);
    expect(
      mockSendPaymentLinkEmail.mock.calls.map((c) => c[0].paymentId),
    ).toEqual(["pay_cons_old", "pay_sub_mid", "pay_cons_new"]);
  });

  it("never reminds after payment or after expiry", async () => {
    db.consultation.findMany.mockResolvedValue([reminderCandidate()]);
    tx.payment.findUnique.mockResolvedValueOnce({
      paymentStatus: "SUCCEEDED",
      expiresAt: inSixHours,
    });
    await remindApprovalPaymentsDue();
    tx.payment.findUnique.mockResolvedValueOnce({
      paymentStatus: "PENDING",
      expiresAt: new Date(Date.now() - 1000),
    });
    await remindApprovalPaymentsDue();
    expect(mockSendPaymentLinkEmail).not.toHaveBeenCalled();
  });
});

describe("the 24 h expiry tells the consultee", () => {
  it("notifies once the lapsed request has committed as EXPIRED", async () => {
    db.consultation.findMany.mockResolvedValue([
      {
        id: "cons_1",
        requestedBy: { user: consultee },
        consultationPlan: { title: "Plan", expertProfile: consultantUser },
        appointment: {
          id: "apt_1",
          organizationId: null,
          payments: [{ id: "pay_1" }],
          occurrences: [{ startsAt: inSixHours }],
        },
      },
    ]);
    tx.consultation.findUnique.mockResolvedValue({
      status: "APPROVED_PENDING_PAYMENT",
      appointment: { id: "apt_1", organizationId: null },
    });
    tx.consultation.updateMany.mockResolvedValue({ count: 1 });
    tx.bookingStatusHistory.create.mockResolvedValue({});
    tx.appointmentOccurrence.findMany.mockResolvedValue([]);
    tx.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([]);
    tx.payment.updateMany.mockResolvedValue({ count: 1 });

    const result = await cleanupExpiredApprovalPendingPayments();
    expect(result.cleanedCount).toBe(1);
    expect(mockNotifyExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: "apt_1",
        consulteeUserId: "u_consultee",
        appointmentType: "CONSULTATION",
        reason: "lapsed",
      }),
    );
  });

  // #1732 — a subscription's placeholder appointment has no tentative
  // occurrence, so only this cohort can see its lapsed link; it now EXPIREs
  // through the same CAS and notifies on the win.
  it("expires a subscription's lapsed link through the shared CAS and notifies", async () => {
    db.consultation.findMany.mockResolvedValue([]);
    db.mentorship.findMany.mockResolvedValue([
      {
        id: "sub_1",
        requestedBy: { user: consultee },
        mentorshipPlan: { title: "Plan", expertProfile: consultantUser },
        appointment: {
          id: "apt_s1",
          organizationId: null,
          payments: [{ id: "pay_s1" }],
          occurrences: [],
        },
      },
    ]);
    tx.mentorship.findUnique.mockResolvedValue({
      status: "APPROVED_PENDING_PAYMENT",
      appointment: { id: "apt_s1", deletedAt: null },
    });
    tx.mentorship.updateMany.mockResolvedValue({ count: 1 });
    tx.bookingStatusHistory.create.mockResolvedValue({});
    tx.appointmentOccurrence.findMany.mockResolvedValue([]);
    tx.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([]);
    tx.payment.updateMany.mockResolvedValue({ count: 1 });

    const result = await cleanupExpiredApprovalPendingPayments();
    expect(result.cleanedCount).toBe(1);
    expect(tx.mentorship.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "sub_1",
          status: { in: ["APPROVED_PENDING_PAYMENT"] },
        }),
        data: expect.objectContaining({ status: "EXPIRED" }),
      }),
    );
    expect(mockNotifyExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: "apt_s1",
        appointmentType: "MENTORSHIP",
        reason: "lapsed",
      }),
    );
  });

  it("skips a subscription whose CAS lost (paid or moved on) without a notice", async () => {
    db.consultation.findMany.mockResolvedValue([]);
    db.mentorship.findMany.mockResolvedValue([
      {
        id: "sub_2",
        requestedBy: { user: consultee },
        mentorshipPlan: { title: "Plan", expertProfile: consultantUser },
        appointment: {
          id: "apt_s2",
          organizationId: null,
          payments: [{ id: "pay_s2" }],
          occurrences: [],
        },
      },
    ]);
    tx.mentorship.findUnique.mockResolvedValue({
      status: "APPROVED",
      appointment: { id: "apt_s2", deletedAt: null },
    });
    tx.mentorship.updateMany.mockResolvedValue({ count: 0 });

    const result = await cleanupExpiredApprovalPendingPayments();
    expect(result.cleanedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
    expect(mockNotifyExpired).not.toHaveBeenCalled();
  });
});

describe("a lapsed pay-link notifies once whichever pass claims it (#1724 QA)", () => {
  it("abandoned sweep wins the CAS first; the approval sweep then finds nothing", async () => {
    // One row, one status, shared by both cohort reads and the CAS.
    let status = "APPROVED_PENDING_PAYMENT";
    const lapsed = new Date(Date.now() - 60 * 1000);
    const payment = {
      id: "pay_1",
      paymentIntent: "order_1",
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: "u_consultee",
      expiresAt: lapsed,
    };
    const consultation = {
      id: "cons_1",
      status,
      requestedBy: { user: consultee },
      consultationPlan: { title: "Plan", expertProfile: consultantUser },
    };
    const appointment = {
      id: "apt_1",
      organizationId: null,
      payments: [payment],
      consultation,
      mentorship: null,
      webinar: null,
      class: null,
      occurrences: [{ startsAt: inSixHours, isTentative: true }],
    };
    // The abandoned cohort sees the held slot's lapsed payment; the approval
    // cohort only sees a row still APPROVED_PENDING_PAYMENT.
    db.appointment.findMany.mockImplementation(async () =>
      status === "APPROVED_PENDING_PAYMENT" ? [appointment] : [],
    );
    db.consultation.findMany.mockImplementation(async () =>
      status === "APPROVED_PENDING_PAYMENT"
        ? [{ ...consultation, appointment }]
        : [],
    );
    tx.payment.findUnique.mockResolvedValue(payment);
    tx.payment.updateMany.mockResolvedValue({ count: 1 });
    tx.appointmentOccurrence.count.mockResolvedValue(0);
    tx.appointmentOccurrence.findMany.mockResolvedValue([]);
    tx.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([]);
    tx.appointment.updateMany.mockResolvedValue({ count: 1 });
    tx.consultation.findUnique.mockImplementation(async () => ({
      status,
      appointment: { id: "apt_1", organizationId: null },
    }));
    // A real CAS: the write lands only while the row is still in the from-set.
    tx.consultation.updateMany.mockImplementation(
      async (args: {
        where: { status: { in: string[] } };
        data: { status: string };
      }) => {
        if (!args.where.status.in.includes(status)) return { count: 0 };
        status = args.data.status;
        return { count: 1 };
      },
    );
    tx.bookingStatusHistory.create.mockResolvedValue({});

    const abandoned = await cleanupAbandonedPayments();
    const approval = await cleanupExpiredApprovalPendingPayments();

    expect(abandoned.cleanedCount).toBe(1);
    expect(approval.totalProcessed).toBe(0);
    expect(status).toBe("EXPIRED");
    expect(mockNotifyExpired).toHaveBeenCalledTimes(1);
    expect(mockNotifyExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: "apt_1",
        consulteeUserId: "u_consultee",
        appointmentType: "CONSULTATION",
        reason: "lapsed",
      }),
    );
  });
});
