/**
 * @jest-environment node
 */

/**
 * A required booking email whose template throws leaves a `review:render_failed`
 * trace row in the staging transaction, like the other required notices; staged
 * with a change that must not commit without it, it throws instead.
 */
const mockStage = jest.fn();
const mockStageRenderFailure = jest.fn();
const mockLoadEmailRecipients = jest.fn();
jest.mock("../../lib/email/deliver", () => ({
  deliver: jest.fn(),
  stage: (...args: unknown[]) => mockStage(...args),
  ...jest
    .requireActual("../fixtures/bulk-staging")
    .bulkStagingVia((...args: unknown[]) => mockStage(...args)),
  attempt: jest.fn(),
  stageRenderFailure: (...args: unknown[]) => mockStageRenderFailure(...args),
}));
jest.mock("../../lib/email/preferences", () => ({
  loadEmailRecipients: (...args: unknown[]) => mockLoadEmailRecipients(...args),
}));
jest.mock("../../lib/email/render", () => ({
  renderEmail: jest.fn().mockRejectedValue(new Error("template threw")),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  stageAppointmentCancelledEmail,
  stageAppointmentCancelledEmailOrAbort,
  stageAppointmentRescheduledEmail,
  stageTrialLifecycleEmail,
} from "@/lib/email/senders/booking";

const recipient = (userId: string, category: string | null) => ({
  userId,
  category,
  email: `${userId}@example.test`,
  name: userId,
  zone: "Asia/Kolkata",
  allowed: true,
  unsubscribeUrl: null,
});
const cancelled = {
  appointmentId: "a-1",
  userIds: ["u-1"],
  attendeeUserIds: [],
  requiredFor: ["u-1"],
  cancelledBy: "Asha",
  dashboardUrl: "/d",
};

beforeEach(() => {
  jest.clearAllMocks();
  mockLoadEmailRecipients.mockResolvedValue([recipient("u-1", null)]);
});

it.each([
  ["cancelled", () => stageAppointmentCancelledEmail(cancelled)],
  [
    "rescheduled",
    () =>
      stageAppointmentRescheduledEmail({
        appointmentId: "a-1",
        userIds: ["u-1"],
        requiredFor: ["u-1"],
        outcome: "PROPOSED",
        appointmentType: "CONSULTATION",
        dashboardUrl: "/d",
      }),
  ],
  [
    "trial cancelled",
    () =>
      stageTrialLifecycleEmail({
        trialId: "t-1",
        userIds: ["u-1"],
        attendeeUserIds: [],
        requiredFor: ["u-1"],
        kind: "TRIAL_CANCELLED",
        planTitle: "Plan",
        dashboardUrl: "/d",
      }),
  ],
])("%s: a render failure stages its trace row", async (_label, stage) => {
  await stage();
  expect(mockStage).not.toHaveBeenCalled();
  expect(mockStageRenderFailure).toHaveBeenCalledTimes(1);
});

it("staged with its change, a required recipient's render failure throws and stages nothing", async () => {
  await expect(
    stageAppointmentCancelledEmailOrAbort({} as never, cancelled),
  ).rejects.toThrow(
    "APPOINTMENT_CANCELLED: 1 required email(s) could not be rendered",
  );
  expect(mockStage).not.toHaveBeenCalled();
  expect(mockStageRenderFailure).not.toHaveBeenCalled();
});

it("staged with its change, an optional recipient's render failure stays a trace row", async () => {
  mockLoadEmailRecipients.mockResolvedValue([recipient("u-2", "APPOINTMENTS")]);
  await stageAppointmentCancelledEmailOrAbort({} as never, cancelled);
  expect(mockStageRenderFailure).toHaveBeenCalledTimes(1);
});
