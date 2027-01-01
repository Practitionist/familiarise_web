/**
 * @vitest-environment node
 */

/**
 * The producers pass the required override for the party the other side's
 * change reached, from the shapes their own reads return; and a completed
 * trial tells the learner "Continue with {expert}" by bell and email and the
 * expert by bell only.
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockAppointmentFind = vi.hoisted(() => vi.fn());
const mockUserFind = vi.hoisted(() => vi.fn());
const mockRescheduleFind = vi.hoisted(() => vi.fn());
const mockOccurrenceFind = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findUnique: (...a: unknown[]) => mockAppointmentFind(...a) },
    user: { findUnique: (...a: unknown[]) => mockUserFind(...a) },
    rescheduleRequest: {
      findUnique: (...a: unknown[]) => mockRescheduleFind(...a),
    },
    appointmentOccurrence: {
      findFirst: (...a: unknown[]) => mockOccurrenceFind(...a),
    },
  },
}));
const mockCancelledBell = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [{ success: true }]),
);
const mockRescheduledBell = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [{ success: true }]),
);
const mockTrialBell = vi.hoisted(() =>
  vi.fn(async (ids: string[], _payload: unknown, ..._rest: unknown[]) =>
    ids.map((id) => ({ success: true, staged: { id } })),
  ),
);
vi.mock("../../lib/novu", () => ({
  notifyAppointmentCancelled: (...a: unknown[]) => mockCancelledBell(...a),
  notifyAppointmentRescheduled: (...a: unknown[]) => mockRescheduledBell(...a),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyTrialCompleted: (ids: string[], payload: unknown, ...rest: unknown[]) =>
    mockTrialBell(ids, payload, ...rest),
}));
const mockCancelledEmail = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => []),
);
const mockTrialEmail = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [{ id: "email" }]),
);
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: (...a: unknown[]) => mockCancelledEmail(...a),
  stageTrialLifecycleEmailOrAbort: (...a: unknown[]) => mockTrialEmail(...a),
}));
const mockRescheduledEmail = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      sent: 1,
      skipped: 0,
      failed: 0,
    };
  }),
);
vi.mock("../../lib/email", () => ({
  sendAppointmentRescheduledEmail: (...a: unknown[]) =>
    mockRescheduledEmail(...a),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

import { notifySeatRemoved } from "@/lib/booking/seat-removed-notice";
import {
  notifyLapsedProposalReleased,
  notifyRescheduleRestored,
} from "@/lib/booking/reschedule-outcome-notice";
import { stageTrialCompletedNotices } from "@/lib/booking/trial-completed-notice";
// Loaded up front so that transforming its module graph does not count against a test's timeout.
import "@/lib/booking/conduct-removal";
import type { Tx } from "@/lib/prisma";

const party = (id: string) => ({ user: { id, name: id } });

beforeEach(() => vi.clearAllMocks());

it("a host removing a free seat reaches the attendee whatever their switches say", async () => {
  mockAppointmentFind.mockResolvedValue({
    appointmentType: "WEBINAR",
    organizationId: null,
    occurrences: [],
    webinar: { webinarPlan: { title: "Talk", expertProfile: party("h") } },
    class: null,
  });
  mockUserFind.mockResolvedValue({ name: "Attendee" });

  await notifySeatRemoved({ appointmentId: "a1", attendeeUserId: "u1" });

  expect(mockCancelledBell.mock.calls[0][2]).toEqual({
    required: { kind: "SEAT_RELEASED", recipients: ["u1"] },
  });
  // A removal, not a cancellation: the event goes ahead without this seat.
  expect(mockCancelledBell.mock.calls[0][1]).toMatchObject({
    seatRemoved: true,
  });
  expect(mockCancelledEmail.mock.calls[0][1]).toMatchObject({
    requiredFor: ["u1"],
    removedFrom: { eventLabel: "webinar", planTitle: "Talk" },
  });
});

it("a conduct removal tells the attendee the host's reason, the case and the 72 hours, and links the case", async () => {
  mockAppointmentFind.mockResolvedValue({
    appointmentType: "CLASS",
    organizationId: null,
    occurrences: [],
    webinar: null,
    class: {
      classPlan: { title: "Beginner Class", expertProfile: party("h") },
    },
  });
  mockUserFind.mockResolvedValue({ name: "Isabella" });
  const removal = {
    note: "Reason: Disrupting the session (talked over the host). Support case FAM-2026-000011 decides within 72 hours; reply there with your side.",
    href: "/dashboard/support/c_case-1",
  };

  await notifySeatRemoved({
    appointmentId: "a1",
    attendeeUserId: "u1",
    removal,
  });

  expect(mockCancelledBell.mock.calls[0][1]).toMatchObject({
    seatRemoved: true,
    removalNote: removal.note,
    dashboardUrl: removal.href,
  });
  expect(mockCancelledEmail.mock.calls[0][1]).toMatchObject({
    reason: removal.note,
    dashboardUrl: removal.href,
  });
});

it("the removed-seat bell template prints the removal note", async () => {
  const template = JSON.stringify(
    await vi.importActual<typeof import("@/lib/novu/templates/b2c")>(
      "@/lib/novu/templates/b2c",
    ),
  );
  expect(template).toContain("payload.removalNote");
});

it.each([
  ["EXPIRED", { kind: "PROPOSAL_LAPSED", recipients: ["c", "e"] }],
  ["WITHDRAWN", { kind: "PROPOSAL_WITHDRAWN", recipients: ["e"] }],
] as const)(
  "a %s proposal's restored notice: required %j",
  async (outcome, required) => {
    mockRescheduleFind.mockResolvedValue({
      initiatedById: "c",
      releasedOccurrenceIds: ["o1"],
      appointment: {
        id: "a1",
        organizationId: null,
        appointmentType: "CONSULTATION",
        consultation: {
          requestedBy: party("c"),
          consultationPlan: { title: "Plan", expertProfile: party("e") },
        },
        mentorship: null,
        trial: null,
      },
    });
    mockOccurrenceFind.mockResolvedValue({
      startsAt: new Date("2026-12-01T04:30:00Z"),
    });

    await notifyRescheduleRestored("r1", outcome, 1);

    expect(mockRescheduledBell.mock.calls[0][2]).toEqual({ required });
    const email = mockRescheduledEmail.mock.calls[0][0] as {
      requiredFor?: string[];
    };
    expect(email.requiredFor).toEqual(required?.recipients);
  },
);

it("a lapsed proposal whose original time was taken: both parties hear the session was released, required", async () => {
  mockRescheduleFind.mockResolvedValue({
    initiatedById: "c",
    releasedOccurrenceIds: ["o1"],
    appointment: {
      id: "a1",
      organizationId: null,
      appointmentType: "CONSULTATION",
      consultation: {
        requestedBy: party("c"),
        consultationPlan: { title: "Plan", expertProfile: party("e") },
      },
      mentorship: null,
      trial: null,
    },
  });
  mockOccurrenceFind.mockResolvedValue({
    startsAt: new Date("2026-12-01T04:30:00Z"),
  });

  await notifyLapsedProposalReleased("r1", 1);

  expect(mockOccurrenceFind.mock.calls.at(-1)?.[0]).toMatchObject({
    where: { completionStatus: "RESCHEDULED" },
  });
  const [userIds, payload, options] = mockRescheduledBell.mock.calls.at(-1)!;
  expect(userIds).toEqual(["c", "e"]);
  expect(payload).toMatchObject({
    outcome: "RELEASED",
    oldDateTime: "2026-12-01T04:30:00.000Z",
  });
  expect(options).toEqual({
    required: { kind: "PROPOSAL_LAPSED", recipients: ["c", "e"] },
  });
  expect(mockRescheduledEmail.mock.calls.at(-1)?.[0]).toMatchObject({
    outcome: "RELEASED",
    requiredFor: ["c", "e"],
  });
});

// The trial's session was held.
const completingTx = {
  appointmentOccurrence: { findFirst: async () => null },
} as unknown as Tx;
const trialParties = {
  trialId: "t1",
  expertUserId: "e",
  learnerUserId: "c",
  expertName: "Asha",
  learnerName: "Ravi",
  planTitle: "Coaching",
  mentorshipPlanId: "plan-1",
  dashboardUrl: "/dashboard/go/auto/appointments",
};

it("a completed trial: the learner's bell and email open the plan, the expert gets a bell only, all in the completing transaction", async () => {
  const staged = await stageTrialCompletedNotices(
    completingTx,
    trialParties,
    null,
  );

  const [learner, expert] = mockTrialBell.mock.calls;
  expect(learner[3]).toEqual({ tx: completingTx, deferAttempt: true });
  expect(expert[3]).toEqual({ tx: completingTx, deferAttempt: true });
  expect(mockTrialEmail.mock.calls[0][0]).toBe(completingTx);
  expect(learner[0]).toEqual(["c"]);
  expect(learner[1]).toMatchObject({
    continueWith: "Asha",
    dashboardUrl: expect.stringContaining("/checkout/plans/mentorship/plan-1"),
  });
  expect(expert[0]).toEqual(["e"]);
  expect(expert[1]).not.toHaveProperty("continueWith");
  expect(mockTrialEmail).toHaveBeenCalledTimes(1);
  expect(mockTrialEmail.mock.calls[0][1]).toMatchObject({
    userIds: ["c"],
    kind: "TRIAL_COMPLETED",
    dashboardUrl: expect.stringContaining("/checkout/plans/mentorship/plan-1"),
  });
  expect(staged.bells).toHaveLength(2);
});

it("a seat-removal email says the learner was removed, never that the class was cancelled", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const React = await import("react");
  const { default: AppointmentCancelledEmail } =
    await import("@/emails/booking/AppointmentCancelledEmail");
  const html = renderToStaticMarkup(
    React.createElement(AppointmentCancelledEmail, {
      recipientName: "Ravi",
      cancelledBy: "Asha",
      removedFrom: { eventLabel: "class", planTitle: "Advanced Class" },
      dashboardUrl: "https://example.test/d",
    }),
  );
  expect(html).toContain("removed you from the class");
  expect(html).not.toMatch(/cancel/i);
});

it("a completed trial's failed email write rejects, so the completion rolls back with it", async () => {
  mockTrialEmail.mockRejectedValueOnce(new Error("insert failed"));

  await expect(
    stageTrialCompletedNotices(completingTx, trialParties, null),
  ).rejects.toThrow("insert failed");
});

it("a conduct removal's note names the reason, the host's words, the case and the 72 hours", async () => {
  expect(
    (
      await vi.importActual<typeof import("@/lib/booking/conduct-removal")>(
        "@/lib/booking/conduct-removal",
      )
    ).removalNote("Disrupting the session", "talked over the host", "FAM-1"),
  ).toBe(
    "Reason: Disrupting the session (talked over the host). Support case FAM-1 decides within 72 hours; reply there with your side.",
  );
});
