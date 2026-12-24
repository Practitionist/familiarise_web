/**
 * @vitest-environment node
 */

/**
 * The expiry notice resolves when its bell or its email cannot be sent, so
 * the sweep that awaits it goes on to drive the refund in the same run.
 */
import { expect, it, vi } from "vitest";
const notifyAppointmentCancelled = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => []),
);
const sendAppointmentCancelledEmail = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
);
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu/service", () => ({
  notifyAppointmentCancelled: (...a: unknown[]) =>
    notifyAppointmentCancelled(...a),
}));
vi.mock("@/lib/novu/outbox", () => ({ attemptTrigger: vi.fn() }));
vi.mock("@/lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  sendAppointmentCancelledEmail: (...a: unknown[]) =>
    sendAppointmentCancelledEmail(...a),
}));
vi.mock("@/lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: vi.fn(),
}));
vi.mock("@/lib/email/send-to-recipients", () => ({
  attemptStaged: vi.fn(),
}));

import {
  notifyConsulteeRequestExpired,
  UNANSWERED_REQUEST_REASON,
} from "@/lib/booking/expiry-notices";

const notice = {
  appointmentId: "apt-1",
  organizationId: null,
  consulteeUserId: "user-1",
  consultantName: "Expert",
  consulteeName: "Learner",
  planTitle: "Plan",
  appointmentType: "CONSULTATION" as const,
  startsAt: null,
  reason: UNANSWERED_REQUEST_REASON,
};

it.each([
  ["the bell", notifyAppointmentCancelled],
  ["the email", sendAppointmentCancelledEmail],
])("resolves when %s cannot be sent", async (_label, send) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  send.mockRejectedValueOnce(new Error("provider down"));
  await expect(notifyConsulteeRequestExpired(notice)).resolves.toBeUndefined();
});
