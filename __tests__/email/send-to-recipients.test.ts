/**
 * @vitest-environment node
 */

/**
 * #1653 — the fan-out honours the gate and attaches the RFC 8058 headers:
 * a recipient with `allowed: false` is skipped, an allowed one is delivered
 * with List-Unsubscribe, and the counts say which was which.
 */

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
const mockDeliver = vi.hoisted(() => vi.fn());
const mockAttempt = vi.hoisted(() => vi.fn());
const mockCaptureMessage = vi.hoisted(() => vi.fn());

vi.mock("../../lib/email/deliver", () => ({
  deliverUnreported: (...args: unknown[]) => mockDeliver(...args),
  stage: vi.fn(),
  attempt: (...args: unknown[]) => mockAttempt(...args),
}));

vi.mock("../../lib/email/render", () => ({
  renderEmail: vi.fn().mockResolvedValue({ html: "<p>hi</p>", text: "hi" }),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

import * as React from "react";
import type { EmailRecipient } from "@/lib/email/preferences";
import {
  attemptStaged,
  sendToRecipients,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { sendNotice } from "@/lib/compliance/erasure/notices";
import { createRunReport } from "@/lib/email/send-report";

const allowed: EmailRecipient = {
  userId: "user_1",
  category: "APPOINTMENTS",
  email: "one@example.com",
  name: "One",
  zone: "Asia/Kolkata",
  allowed: true,
  unsubscribeUrl: "https://app.test/api/notifications/unsubscribe?u=user_1&t=x",
};
const blocked: EmailRecipient = {
  ...allowed,
  userId: "user_2",
  email: "two@example.com",
  allowed: false,
};

afterEach(() => vi.clearAllMocks());

it("delivers to allowed recipients with one-click headers and skips the rest", async () => {
  mockDeliver.mockResolvedValue({ success: true, data: {} });
  vi.spyOn(console, "info").mockImplementation(() => {});

  const result = await sendToRecipients({
    recipients: [allowed, blocked],
    emailType: "TEST_EMAIL",
    from: "Familiarise <notifications@mail.test>",
    subject: (r) => `Hello ${r.name}`,
    render: () => React.createElement("p", null, "hi"),
    entityRef: "test:1",
    budgetMs: 1000,
  });

  expect(result).toEqual({ sent: 1, skipped: 1, failed: 0 });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  expect(mockDeliver).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "one@example.com",
      subject: "Hello One",
      // Stored on the row so every attempt rechecks this account and category.
      deliveryPolicy: { userId: "user_1", category: "APPOINTMENTS" },
      headers: {
        "List-Unsubscribe": `<${allowed.unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    }),
    "TEST_EMAIL",
    // The call's one report, which a quota line this send crosses joins.
    expect.objectContaining({
      entityRef: "test:1",
      budgetMs: 1000,
      report: expect.anything(),
    }),
  );
});

const failed = (kind: string) => ({
  success: false,
  error: new Error(kind),
  staged: true,
  failure: { kind, message: `${kind}: refused` },
});
const stagedRows = (n: number): StagedRecipientEmail[] =>
  Array.from({ length: n }, (_, i) => ({
    staged: { id: `fe-${i}`, idempotencyKey: `k-${i}` },
    message: {
      from: "a@mail.test",
      to: `r${i}@example.com`,
      subject: "s",
      html: "<p/>",
    },
  }));

describe("attemptStaged", () => {
  it("stops at a quota refusal and leaves the remaining rows, already held, for the relay", async () => {
    mockAttempt.mockResolvedValue({
      ...failed("quota_daily"),
      failure: { ...failed("quota_daily").failure, stopAlert: true },
    });

    await attemptStaged(stagedRows(10), "APPOINTMENT_BOOKED", 1000);

    expect(mockAttempt).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-quota", "daily"],
      extra: { counts: { quota_daily: 1 }, notAttempted: 9 },
    });
  });

  it.each([
    ["terminal:invalid_api_key", 1],
    ["transient", 0],
  ])(
    "reports 50 %s failures in one fan-out %i time(s)",
    async (kind, captures) => {
      mockAttempt.mockResolvedValue(failed(kind));

      await attemptStaged(stagedRows(50), "PAYMENT_SUCCESS", 1000);

      expect(mockAttempt).toHaveBeenCalledTimes(50);
      expect(mockCaptureMessage).toHaveBeenCalledTimes(captures);
    },
  );

  it("reports the erasure notice's terminal failure once", async () => {
    mockAttempt.mockResolvedValue(failed("terminal:invalid_from_address"));

    await sendNotice({ ...stagedRows(1)[0], emailType: "ERASURE_COMPLETED" });

    expect(mockAttempt).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-send-terminal", "invalid_from_address"],
      tags: { emailType: "ERASURE_COMPLETED" },
    });
  });

  it("adds the erasure sweep's notices to the sweep's one report", async () => {
    mockAttempt.mockResolvedValue(failed("terminal:invalid_from_address"));
    const report = createRunReport();

    for (const row of stagedRows(2)) {
      await sendNotice({ ...row, emailType: "ERASURE_COMPLETED" }, report);
    }
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    report.flush();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it("reports a fan-out's render failures once, not once per recipient", async () => {
    const { renderEmail } =
      (await import("../../lib/email/render")) as unknown as {
        renderEmail: Mock;
      };
    const sentry = (await import("@sentry/nextjs")) as unknown as {
      captureException: Mock;
    };
    renderEmail.mockRejectedValueOnce(new Error("template threw"));
    renderEmail.mockRejectedValueOnce(new Error("template threw"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendToRecipients({
      recipients: [allowed, allowed],
      emailType: "TEST_EMAIL",
      from: "Familiarise <notifications@mail.test>",
      subject: () => "Hello",
      render: () => React.createElement("p", null, "hi"),
      entityRef: "test:1",
      budgetMs: 1000,
    });

    expect(result.failed).toBe(2);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      extra: { failed: 2 },
    });
  });

  it("reports a fan-out's failed staging writes once, not once per recipient", async () => {
    // The row could not be written, so the message went out send-first.
    mockDeliver.mockResolvedValue({
      success: true,
      staged: false,
      stageFailed: "connection lost",
    });

    await sendToRecipients({
      recipients: [allowed, allowed],
      emailType: "TEST_EMAIL",
      from: "Familiarise <notifications@mail.test>",
      subject: () => "Hello",
      render: () => React.createElement("p", null, "hi"),
      entityRef: "test:1",
      budgetMs: 1000,
    });

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      extra: { counts: { stage_failed: 2 } },
    });
  });

  it("reports a fan-out through sendToRecipients once, with counts by kind", async () => {
    mockDeliver
      .mockResolvedValueOnce(failed("terminal:invalid_api_key"))
      .mockResolvedValueOnce(failed("transient"))
      .mockResolvedValueOnce(failed("terminal:invalid_api_key"));

    const result = await sendToRecipients({
      recipients: [allowed, allowed, allowed],
      emailType: "TEST_EMAIL",
      from: "Familiarise <notifications@mail.test>",
      subject: () => "Hello",
      render: () => React.createElement("p", null, "hi"),
      entityRef: "test:1",
      budgetMs: 1000,
    });

    expect(result.failed).toBe(0);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-send-terminal", "invalid_api_key"],
      extra: { counts: { "terminal:invalid_api_key": 2, transient: 1 } },
    });
  });
});
