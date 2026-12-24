/**
 * @vitest-environment node
 */

/**
 * A notice the other party causes skips the recipient's switches through a
 * per-send override; the same template sent about the recipient's own action
 * stays gated, and erasure still stops both. The real-Postgres twin of these
 * pins is `__tests__/db/required-notices.db.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockUpsert = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findMany: (...args: unknown[]) => mockFindMany(...args) },
    notificationOutbox: { upsert: (...args: unknown[]) => mockUpsert(...args) },
  },
}));
vi.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger: vi.fn(), triggerBulk: vi.fn() }),
}));

import { resolveRecipientBellPolicy } from "@/lib/novu/policy";
import {
  notifyAppointmentCancelled,
  notifyAppointmentRescheduled,
  sessionMovesText,
} from "@/lib/novu/service";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { loadEmailRecipients } from "@/lib/email/preferences";
import {
  REQUIRED_NOTICE_KINDS,
  requiredNoticeOf,
} from "@/lib/notifications/required-notices";
import { refundNoticeText } from "@/lib/notifications/refund-wording";
import {
  CLASS_SESSION_REFUND_REASON,
  STAFF_CANCEL_REFUND_REASON,
  cancelRefundReason,
  classEndedEarlyRefundReason,
  creditCancelRefundReason,
  refundNoticeKind,
  rejectionRefundReason,
  trialCancelRefundReason,
  seatRemovalRefundReason,
  wholeEventCancelRefundReason,
} from "@/lib/payments/operations/refund-cause";

const MUTED = {
  allNotifications: false,
  inAppEnabled: false,
  emailEnabled: false,
  appointmentReminders: false,
  paymentNotifications: false,
  mentorshipAlerts: false,
  trialNotifications: false,
  supportUpdates: false,
  feedbackAlerts: false,
  orgBillingAlerts: false,
  orgMembershipAlerts: false,
  orgProgramAlerts: false,
};

const user = (id: string, erased = false) => ({
  id,
  email: `${id}@example.test`,
  name: id,
  timezone: "Asia/Kolkata",
  erasedAt: erased ? new Date() : null,
  notificationPreferences: MUTED,
});

beforeEach(() => {
  mockFindMany.mockReset();
  mockUpsert.mockReset();
  mockUpsert.mockImplementation(async function ({ create }) {
    return {
      id: create.transactionId,
      ...create,
      attempts: 0,
    };
  });
});

describe("the bell gate", () => {
  it("lets a required send through every switch, never past erasure", async () => {
    mockFindMany.mockResolvedValue([user("muted"), user("erased", true)]);
    const required = await resolveRecipientBellPolicy(
      NOVU_WORKFLOWS.APPOINTMENT_CANCELLED,
      ["muted", "erased"],
      { required: true },
    );
    const ownAction = await resolveRecipientBellPolicy(
      NOVU_WORKFLOWS.APPOINTMENT_CANCELLED,
      ["muted", "erased"],
    );
    expect(required.allowedRecipients).toEqual(["muted"]);
    expect(ownAction.allowedRecipients).toEqual([]);
  });

  it.each(REQUIRED_NOTICE_KINDS)(
    "%s: stages the listed recipient with the kind on the row, and drops the rest",
    async (kind) => {
      mockFindMany.mockResolvedValue([user("buyer"), user("expert")]);
      const results = await notifyAppointmentCancelled(
        ["buyer", "expert"],
        {
          ...notificationScope(null),
          appointmentType: "CONSULTATION",
          expertName: "Expert",
          learnerName: "Buyer",
          planTitle: "Plan",
          dashboardUrl: "/dashboard",
          cancelledBy: "expert",
        },
        { deferAttempt: true, required: { kind, recipients: ["buyer"] } },
      );
      expect(mockUpsert).toHaveBeenCalledTimes(1);
      const { create } = mockUpsert.mock.calls[0][0];
      expect(create.recipients).toEqual(["buyer"]);
      expect(requiredNoticeOf(create.payload)).toBe(kind);
      expect(results.filter((r) => r.staged)).toHaveLength(1);
    },
  );
});

describe("the email gate", () => {
  it("sends a required notice to a muted recipient without an unsubscribe link, and keeps the rest gated", async () => {
    mockFindMany.mockResolvedValue([
      user("buyer"),
      user("expert"),
      user("erased", true),
    ]);
    const recipients = await loadEmailRecipients(
      ["buyer", "expert", "erased"],
      "APPOINTMENTS",
      undefined,
      ["buyer", "erased"],
    );
    expect(recipients.map((r) => [r.userId, r.allowed, r.category])).toEqual([
      ["buyer", true, null],
      ["expert", false, "APPOINTMENTS"],
    ]);
    expect(recipients[0].unsubscribeUrl).toBeNull();
  });
});

describe("refund cause", () => {
  it("marks only the host side's refunds as required", () => {
    expect(refundNoticeKind(cancelRefundReason(100, "expert"))).toBe(
      "REFUND_FROM_HOST_CANCEL",
    );
    expect(refundNoticeKind(cancelRefundReason(50, "learner"))).toBeNull();
    expect(
      refundNoticeKind(wholeEventCancelRefundReason("class", "host ill")),
    ).toBe("REFUND_FROM_HOST_CANCEL");
    expect(
      refundNoticeKind(classEndedEarlyRefundReason({ held: 3, sold: 8 })),
    ).toBe("REFUND_FROM_HOST_CANCEL");
    expect(
      refundNoticeKind(seatRemovalRefundReason("webinar", "w1", true, 100)),
    ).toBe("SEAT_RELEASED");
    expect(
      refundNoticeKind(seatRemovalRefundReason("webinar", "w1", false, 100)),
    ).toBeNull();
    expect(refundNoticeKind("support refund")).toBeNull();
    expect(refundNoticeKind(cancelRefundReason(100, "staff"))).toBe(
      "REFUND_FROM_STAFF_CANCEL",
    );
    expect(
      refundNoticeKind(wholeEventCancelRefundReason("webinar", "x", true)),
    ).toBe("REFUND_FROM_STAFF_CANCEL");
    expect(refundNoticeKind(STAFF_CANCEL_REFUND_REASON.MODERATION)).toBe(
      "REFUND_FROM_STAFF_CANCEL",
    );
    expect(refundNoticeKind(STAFF_CANCEL_REFUND_REASON.MAINTENANCE)).toBe(
      "REFUND_FROM_STAFF_CANCEL",
    );
    expect(refundNoticeKind(rejectionRefundReason("consultation", 100))).toBe(
      "REQUEST_DECLINED",
    );
    expect(refundNoticeKind(CLASS_SESSION_REFUND_REASON.HOST_CANCELLED)).toBe(
      "CLASS_SESSION_REFUNDED",
    );
    expect(refundNoticeKind(CLASS_SESSION_REFUND_REASON.HOST_VOIDED)).toBe(
      "CLASS_SESSION_REFUNDED",
    );
    expect(refundNoticeKind(CLASS_SESSION_REFUND_REASON.VOIDED)).toBeNull();
    expect(refundNoticeKind(CLASS_SESSION_REFUND_REASON.OWN_CANCEL)).toBeNull();
    const tier = { tierRefundPct: 100, creditRestoresInFull: false };
    expect(refundNoticeKind(trialCancelRefundReason("expert", tier))).toBe(
      "REFUND_FROM_HOST_CANCEL",
    );
    expect(
      refundNoticeKind(trialCancelRefundReason("organisation", tier)),
    ).toBe("REFUND_FROM_HOST_CANCEL");
    expect(refundNoticeKind(trialCancelRefundReason("staff", tier))).toBe(
      "REFUND_FROM_STAFF_CANCEL",
    );
    expect(
      refundNoticeKind(trialCancelRefundReason("learner", tier)),
    ).toBeNull();
  });
});

describe("copy", () => {
  it("a series move lists ten sessions, then the rest as a count", () => {
    const moves = Array.from({ length: 12 }, (_, i) => ({
      from: new Date(Date.UTC(2026, 11, 1 + i, 4, 30)).toISOString(),
      to: new Date(Date.UTC(2026, 11, 1 + i, 6, 30)).toISOString(),
    }));
    const text = sessionMovesText(moves, "Asia/Kolkata");
    expect(text.split(" → ")).toHaveLength(11);
    expect(text.endsWith("; and 2 more")).toBe(true);
  });

  it("a proposal names its answer-by time in the recipient's zone", async () => {
    mockFindMany.mockResolvedValue([
      { ...user("buyer"), notificationPreferences: null },
    ]);
    await notifyAppointmentRescheduled(
      ["buyer"],
      {
        ...notificationScope(null),
        appointmentType: "CONSULTATION",
        expertName: "Expert",
        learnerName: "Buyer",
        planTitle: "Plan",
        dashboardUrl: "/dashboard",
        outcome: "PROPOSED",
        oldDateTime: "2026-12-01T04:30:00.000Z",
        newDateTime: "2026-12-02T04:30:00.000Z",
        respondBy: "2026-11-30T12:30:00.000Z",
      },
      { deferAttempt: true },
    );
    const { create } = mockUpsert.mock.calls[0][0];
    expect(create.payload.respondByIso).toBe("2026-11-30T12:30:00.000Z");
    expect(create.payload.respondBy).toMatch(/30 Nov 2026.*6:00 PM/);
  });
});

describe("credit-funded refunds keep their cause", () => {
  it("a host's or staff cancel of a credit-funded booking is required; the learner's own is not", () => {
    expect(refundNoticeKind(creditCancelRefundReason(100, "expert"))).toBe(
      "REFUND_FROM_HOST_CANCEL",
    );
    expect(
      refundNoticeKind(creditCancelRefundReason(100, "organisation")),
    ).toBe("REFUND_FROM_HOST_CANCEL");
    expect(refundNoticeKind(creditCancelRefundReason(100, "staff"))).toBe(
      "REFUND_FROM_STAFF_CANCEL",
    );
    expect(
      refundNoticeKind(creditCancelRefundReason(50, "learner")),
    ).toBeNull();
  });
});

describe("refund wording", () => {
  it("a refund still pending has started; only a settled one is on its way", () => {
    expect(refundNoticeText(50_000, "INR", true, "GATEWAY")).toBe(
      "Your ₹500.00 refund has started and usually reaches you in 5–7 working days.",
    );
    expect(refundNoticeText(50_000, "INR", false, "GATEWAY")).toBe(
      "A refund of ₹500.00 is on its way",
    );
  });
});
