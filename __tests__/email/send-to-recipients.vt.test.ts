/**
 * @vitest-environment node
 */

/**
 * #1653 — the fan-out honours the gate and attaches the RFC 8058 headers:
 * a recipient with `allowed: false` is skipped, an allowed one is delivered
 * with List-Unsubscribe, and the counts say which was which.
 */

import { expect, it, vi } from "vitest";
const mockDeliver = vi.hoisted(() => vi.fn());

vi.mock("../../lib/email/deliver", () => ({
  deliver: (...args: unknown[]) => mockDeliver(...args),
  stage: vi.fn(),
  attempt: vi.fn(),
}));

vi.mock("../../lib/email/render", () => ({
  renderEmail: vi.fn().mockResolvedValue({ html: "<p>hi</p>", text: "hi" }),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import * as React from "react";
import type { EmailRecipient } from "@/lib/email/preferences";
import { sendToRecipients } from "@/lib/email/send-to-recipients";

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
    { entityRef: "test:1", budgetMs: 1000 },
  );
});
