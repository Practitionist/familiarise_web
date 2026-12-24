/** @vitest-environment node */

// A maintenance freeze of a webinar or class tells its seat holders and host
// as a required notice, and rings the plan's current team as an optional bell
// with no email.

import { beforeEach, expect, it, vi } from "vitest";
const mockNotify = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => []));
const mockEmail = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => []));
const mockTeam = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<string[]> => []),
);
vi.mock("@/lib/novu/service", () => ({
  notifyAppointmentCancelled: (...args: unknown[]) => mockNotify(...args),
}));
vi.mock("@/lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: (...args: unknown[]) => mockEmail(...args),
}));
vi.mock("@/lib/collaborators/recipients", () => ({
  collaboratorUserIds: (...args: unknown[]) => mockTeam(...args),
}));
vi.mock("@/lib/booking/transitions", () => ({
  SLOT_RESCHEDULABLE_FROM: ["SCHEDULED"],
  transitionConsultationRequest: vi.fn(),
  transitionMentorshipRequest: vi.fn(),
  transitionWebinarEvent: vi.fn(),
  transitionClassEvent: vi.fn(),
  transitionOccurrenceCompletion: vi.fn(),
  transitionTrial: vi.fn(),
}));
vi.mock("@/lib/booking/reschedule-decline", () => ({
  declineOpenReschedules: vi.fn(),
}));
vi.mock("@/lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  liveParticipant: () => ({}),
  NOT_COLLABORATOR_ROW: {},
}));
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  stampRefundsOwed: vi.fn(async () => 0),
  heldInsteadOf: vi.fn(async () => []),
}));
vi.mock("@/lib/trials/cancellation", () => ({
  softCancelTrialAppointmentInTx: vi.fn(),
}));

const host = { id: "u-host", name: "Host" };
let appointment: Record<string, unknown>;
const tx = vi.hoisted(() => ({
  // An extra session still ahead, which ends with its class.
  appointment: {
    findFirst: vi.fn(async function () {
      return { id: "extra-1" };
    }),
  },
  appointmentOccurrence: {
    findFirst: vi.fn(async function () {
      return { id: "occ-1" };
    }),
    findMany: vi.fn(async () => [
      { id: "occ-1", startsAt: new Date("2026-12-01T10:00:00Z"), appointment },
    ]),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  ALLOCATION_TX_MAX_WAIT_MS: 1,
  ALLOCATION_TX_TIMEOUT_MS: 1,
  default: {
    $transaction: (run: (db: unknown) => unknown) => run(tx),
  },
}));

import { toWire } from "@/lib/novu/templates";
import { freezeAppointments } from "@/actions/maintenance/freeze-appointments";

const START = new Date("2026-12-01T09:00:00Z");
const END = new Date("2026-12-01T12:00:00Z");
const group = (event: Record<string, unknown>) => ({
  id: "apt-1",
  organizationId: null,
  // The host's own EXPERT row is a live participant too.
  participants: [
    { userId: "u-seat", role: "LEARNER" },
    { userId: "u-host", role: "EXPERT" },
  ],
  payments: [],
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
  ...event,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockTeam.mockResolvedValue([]);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

it.each([
  [
    "webinar",
    "wp-1",
    group({
      webinar: {
        id: "w-1",
        webinarPlanId: "wp-1",
        webinarPlan: { title: "Systems", expertProfile: { user: host } },
      },
    }),
  ],
  [
    "class",
    "cp-1",
    group({
      class: {
        id: "c-1",
        classPlanId: "cp-1",
        classPlan: { title: "Systems", expertProfile: { user: host } },
      },
    }),
  ],
] as const)(
  "a frozen %s rings the plan's team once, as an optional bell with no email",
  async (planType, planId, frozen) => {
    appointment = frozen;
    // A team member the required notice already reaches is not rung twice.
    mockTeam.mockResolvedValue(["u-cohost", "u-host"]);

    await freezeAppointments(START, END, "apt-1");

    expect(mockTeam).toHaveBeenCalledWith(planType, planId, tx);
    const maintenance = "Scheduled platform maintenance";
    expect(mockNotify.mock.calls[0][1]).toMatchObject({
      reason:
        planType === "class"
          ? `${maintenance}. Its extra sessions are cancelled too`
          : maintenance,
    });
    expect(mockNotify).toHaveBeenCalledTimes(2);
    const [toSeats, toTeam] = mockNotify.mock.calls;
    expect(toSeats[0]).toEqual(["u-seat", "u-host"]);
    expect(toSeats[2]).toMatchObject({
      required: {
        kind: "CANCELLED_BY_STAFF",
        recipients: ["u-seat", "u-host"],
      },
    });
    expect(toTeam[0]).toEqual(["u-cohost"]);
    expect(toTeam[2]).toEqual({
      tx,
      deferAttempt: true,
      entityRef: "appointment:apt-1",
      dedupeKey: "maintenance-cancel:apt-1:team",
    });
    expect(mockEmail).toHaveBeenCalledTimes(1);
    // The bell above stays required for the host; the email is required only for the seat.
    expect(mockEmail.mock.calls[0][1]).toMatchObject({
      userIds: ["u-seat", "u-host"],
      attendeeUserIds: ["u-seat"],
      requiredFor: ["u-seat"],
    });
  },
);

it("a frozen mentorship's notice says that its extra sessions end with it", async () => {
  appointment = group({
    mentorship: {
      id: "m-1",
      mentorshipPlan: { title: "Twelve weeks", expertProfile: { user: host } },
      requestedBy: { user: { id: "u-seat", name: "Learner" } },
    },
  });
  await freezeAppointments(START, END, "apt-1");
  expect(mockNotify.mock.calls[0][1]).toMatchObject({
    reason: expect.stringContaining("Its extra sessions are cancelled too"),
  });
});

it("a frozen event links its list, because its refunded seats can no longer open it, and a 1:1 links its booking", async () => {
  const item = expect.stringMatching(
    /\/dashboard\/go\/auto\/appointments\/apt-1$/,
  );
  const list = expect.stringMatching(/\/dashboard\/go\/auto\/appointments$/);
  const opens = () => ({
    bell: toWire(
      "appointment-cancelled",
      mockNotify.mock.calls[0][1] as Record<string, unknown>,
    ).payload.href,
    email: (mockEmail.mock.calls[0][1] as { dashboardUrl: string })
      .dashboardUrl,
  });
  appointment = group({
    webinar: {
      id: "w-1",
      webinarPlanId: "wp-1",
      webinarPlan: { title: "Systems", expertProfile: { user: host } },
    },
  });
  await freezeAppointments(START, END, "apt-1");
  expect(opens()).toEqual({ bell: list, email: list });
  // The bell still names the booking it is about.
  expect(mockNotify.mock.calls[0][2]).toMatchObject({
    entityRef: "appointment:apt-1",
  });

  vi.clearAllMocks();
  appointment = group({
    consultation: {
      id: "con-1",
      consultationPlan: { title: "Call", expertProfile: { user: host } },
      requestedBy: { user: { id: "u-seat", name: "Learner" } },
    },
  });
  await freezeAppointments(START, END, "apt-1");
  expect(opens()).toEqual({ bell: item, email: item });
});

it("a plan with no team gets no second bell", async () => {
  appointment = group({
    webinar: {
      id: "w-1",
      webinarPlanId: "wp-1",
      webinarPlan: { title: "Systems", expertProfile: { user: host } },
    },
  });
  await freezeAppointments(START, END, "apt-1");
  expect(mockNotify).toHaveBeenCalledTimes(1);
});

it("a frozen extra session tells its class's seats, host and team, and cancels only itself", async () => {
  const { transitionClassEvent, transitionOccurrenceCompletion } =
    await import("@/lib/booking/transitions");
  mockTeam.mockResolvedValue(["u-cohost"]);
  appointment = group({
    id: "extra-1",
    participants: [],
    extraOf: {
      participants: [{ userId: "u-seat", role: "LEARNER" }],
      mentorship: null,
      class: {
        id: "c-1",
        classPlanId: "cp-1",
        classPlan: { title: "Systems", expertProfile: { user: host } },
      },
    },
  });

  await freezeAppointments(START, END, "extra-1");

  const [toSeats, toTeam] = mockNotify.mock.calls;
  expect(toSeats[0]).toEqual(["u-seat", "u-host"]);
  expect(toSeats[1]).toMatchObject({ planTitle: "Systems" });
  expect(toTeam[0]).toEqual(["u-cohost"]);
  expect(mockEmail.mock.calls[0][1]).toMatchObject({
    attendeeUserIds: ["u-seat"],
  });
  expect(transitionClassEvent).not.toHaveBeenCalled();
  expect(transitionOccurrenceCompletion).toHaveBeenCalledTimes(1);
});
