/**
 * @vitest-environment node
 */

// Invariant: a negative verdict is written only together with its notices. When
// an eligible recipient's email fails to render, the slot pass defers: no
// verdict, no outcomeAt, so no report window; the next pass writes both.

import { expect, it, vi } from "vitest";
const transition = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => 1));
vi.mock("../../lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: (...a: unknown[]) => transition(...a),
}));
vi.mock("../../lib/meetings/settle-attendance", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/meetings/settle-attendance")
  >("../../lib/meetings/settle-attendance")),
  settleOccurrenceAttendance: vi.fn(async function () {
    return {
      kind: "settled",
      // The host leaves at 30 of 60 minutes: a cut-short session.
      intervals: [
        { userId: "host", joinedAt: at(0), leftAt: at(30) },
        { userId: "learner", joinedAt: at(0), leftAt: at(60) },
      ],
    };
  }),
}));
// The learner reads email only: in-app is off, so no bell would reach them.
vi.mock("../../lib/novu/policy", () => ({
  bellRecipientZones: vi.fn(async () => new Map()),
}));
vi.mock("../../lib/email/preferences", () => ({
  EMAIL_PREFERENCE_SELECT: undefined,
  loadEmailRecipients: vi.fn(async () => [
    {
      userId: "learner",
      category: "APPOINTMENTS",
      email: "learner@example.com",
      name: "Asha",
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    },
  ]),
}));
const renderEmail = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      html: "<p>notice</p>",
      text: "notice",
    };
  }),
);
vi.mock("../../lib/email/render", () => ({
  renderEmail: (...a: unknown[]) => renderEmail(...a),
}));
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: (...a: unknown[]) => captureException(...a),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
const emailRows = vi.hoisted(() =>
  vi.fn(async ({ data }: { data: { recipient: string }[] }) =>
    data.map((row, i) => ({ id: `fe-${i}`, recipient: row.recipient })),
  ),
);
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    appointment: { findUnique: vi.fn(async () => PARTIES) },
    user: { findMany: vi.fn(async () => []) },
    recording: { count: vi.fn(async () => 0) },
    meeting: {
      findUnique: vi.fn(async function () {
        return {
          endedAt: at(60),
          endedReason: "CALL_ENDED",
          streamCallId: "c",
          attendanceSettledAt: null,
        };
      }),
    },
    appointmentParticipant: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    // The session's number, which a class seat's stored list is read against.
    appointmentOccurrence: {
      findUnique: vi.fn(async function () {
        return { ordinal: 1 };
      }),
    },
    notificationOutbox: { createManyAndReturn: vi.fn(async () => []) },
    emailOutbox: {
      createManyAndReturn: (...a: unknown[]) =>
        emailRows(...(a as [{ data: { recipient: string }[] }])),
    },
    emailSuppression: { findMany: vi.fn(async () => []) },
  };
  client.$executeRaw = vi.fn(async () => 1);
  // A raw read returns the stored label, not the enum value.
  client.$queryRaw = vi.fn(async () => [
    {
      endedAt: at(60),
      endedReason: "call_ended",
      streamCallId: "c",
      settledAt: null,
    },
  ]);
  client.$transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(client));
  return { __esModule: true, default: client };
});

import {
  decideSlotOutcome,
  type OutcomeSlot,
} from "../../lib/booking/session-outcome-sweep";

function at(m: number) {
  return new Date(Date.UTC(2026, 10, 23, 10, 0) + m * 60_000);
}

const PARTIES = vi.hoisted(() => ({
  organizationId: null,
  consultation: null,
  mentorship: {
    mentorshipPlan: {
      title: "Weekly mentoring",
      recordingEnabled: false,
      expertProfile: { userId: "host" },
    },
  },
  trial: null,
  webinar: null,
  class: null,
  participants: [
    {
      userId: "learner",
      status: "CONFIRMED",
      createdAt: new Date("2026-11-01T09:00:00Z"),
      paymentId: null,
    },
  ],
  payments: [],
}));

const slot = {
  id: "occ-1",
  appointmentId: "apt-1",
  startsAt: at(0),
  endsAt: at(60),
  meeting: {
    id: "m-1",
    streamCallId: "c",
    extendedSeconds: 0,
    attendanceSettledAt: null,
    endedAt: at(60),
    endedReason: "CALL_ENDED",
  },
  appointment: {
    organizationId: null,
    mentorshipId: "sub-1",
    consultationId: null,
    classId: null,
    webinarId: null,
    mentorship: {
      mentorshipPlan: { expertProfile: { userId: "host" } },
    },
  },
} as unknown as OutcomeSlot;

it("an email-only learner's failed render defers the verdict, and the retry writes the verdict with that learner's email row", async () => {
  const failures = { add: vi.fn(), flush: vi.fn() };
  renderEmail.mockRejectedValueOnce(new Error("template threw"));

  const first = await decideSlotOutcome(slot, {
    now: at(120),
    outages: [],
    failures,
  });
  expect(first).toEqual({ kind: "deferred", reason: "notices-unprepared" });
  expect(transition).not.toHaveBeenCalled();
  expect(emailRows).not.toHaveBeenCalled();
  // Reported once through the run's reporter, never per row to Sentry.
  expect(failures.add).toHaveBeenCalledTimes(1);
  expect(captureException).not.toHaveBeenCalled();

  const next = await decideSlotOutcome(slot, {
    now: at(130),
    outages: [],
    failures,
  });
  expect(next).toMatchObject({ kind: "written", to: "VOIDED", moved: true });
  expect(transition).toHaveBeenCalledTimes(1);
  expect(transition.mock.calls[0][1]).toMatchObject({
    data: { outcome: "CUT_SHORT", outcomeAt: at(130) },
  });
  expect(emailRows).toHaveBeenCalledTimes(1);
  expect(emailRows.mock.calls[0][0].data).toEqual([
    expect.objectContaining({
      recipient: "learner@example.com",
      emailType: "SESSION_OUTCOME_PROPOSED",
    }),
  ]);
});
