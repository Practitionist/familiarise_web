/**
 * @vitest-environment node
 */

/**
 * #1653 — the account notices are never gated: `sendAccountSuspendedEmail`
 * loads recipients with a `null` category and reaches `deliver` even when
 * the mocked preference row has email off. A gated sender with an
 * `allowed: false` recipient never reaches `deliver`.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockDeliver = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());

vi.mock("../../lib/email/deliver", () => ({
  deliver: (...args: unknown[]) => mockDeliver(...args),
  deliverUnreported: (...args: unknown[]) => mockDeliver(...args),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findMany: (...args: unknown[]) => mockFindMany(...args) },
  },
}));
vi.mock("../../lib/email/render", () => ({
  renderEmail: vi.fn().mockResolvedValue({ html: "<p>hi</p>", text: "hi" }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// The real gate runs against the mocked user read; the wrapper only records
// the category it was called with.
vi.mock("../../lib/email/preferences", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/email/preferences")
  >("../../lib/email/preferences");
  return {
    ...actual,
    loadEmailRecipients: vi.fn(actual.loadEmailRecipients),
  };
});

import { loadEmailRecipients } from "@/lib/email/preferences";
import {
  sendAccountSuspendedEmail,
  sendSupportTicketUpdateEmail,
  supportNextStepText,
} from "@/lib/email/senders/people";

// Every switch off: a gated category would skip this user.
const emailOff = {
  allNotifications: true,
  emailEnabled: false,
  appointmentReminders: true,
  paymentNotifications: true,
  mentorshipAlerts: true,
  trialNotifications: true,
  supportUpdates: false,
  feedbackAlerts: true,
  orgBillingAlerts: true,
  orgMembershipAlerts: true,
  orgProgramAlerts: true,
};

const user = {
  id: "user_1",
  email: "one@example.com",
  name: "One",
  timezone: "Asia/Kolkata",
  notificationPreferences: emailOff,
};

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  mockFindMany.mockResolvedValue([user]);
  mockDeliver.mockResolvedValue({ success: true, data: {} });
});

it("suspended: null category, delivered although email is switched off", async () => {
  const result = await sendAccountSuspendedEmail(
    {
      userId: "user_1",
      reason: "Repeated no-shows",
      suspendedUntil: new Date("2026-09-22T11:00:00Z"),
      appointmentsCancelled: 2,
    },
    5_000,
  );

  expect(loadEmailRecipients).toHaveBeenCalledWith(
    ["user_1"],
    null,
    undefined,
    undefined,
  );
  expect(result).toEqual({ sent: 1, skipped: 0, failed: 0 });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  expect(mockDeliver).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "one@example.com",
      subject: "Your Familiarise account is suspended",
      headers: undefined,
    }),
    "ACCOUNT_SUSPENDED",
    expect.objectContaining({ entityRef: "user:user_1", budgetMs: 5_000 }),
  );
});

it("support update: a recipient who turned support mail off is skipped", async () => {
  const result = await sendSupportTicketUpdateEmail(
    {
      ticketId: "t_1",
      ownerUserId: "user_1",
      reference: "ST-1",
      title: "Refund",
      statusCode: "RESOLVED",
      statusLabel: "resolved",
      ticketUrl: "/dashboard",
    },
    5_000,
  );

  expect(result).toEqual({ sent: 0, skipped: 1, failed: 0 });
  expect(mockDeliver).not.toHaveBeenCalled();
});

it("support update: the resolved next step points to the reopen button and appeal, not a reply", () => {
  const text = supportNextStepText("RESOLVED");
  expect(text).toContain("A reply won't reopen it");
  expect(text).toContain('"This didn\'t fix it" within 14 days');
  expect(text).toContain("appeal");
  expect(text).not.toMatch(/will be reopened/);
});
