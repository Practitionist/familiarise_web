// #1073 — the two reads widened to carry sessions to the slot picker, pinned
// to the five scheduling fields they are allowed to carry.
//
// `readAppointmentDetail`'s slots come from an `include`, so each row also
// holds the attendee list (`user[]`: id, name, image) and the session's
// recording URLs. On a class or webinar every enrolled user is connected to
// every slot, so spreading a term of sessions into an RSC payload ships the
// whole roster several hundred times over. Same shape as the consultant-PII
// leak #946 fixed with a select-allowlist.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockedFunction,
} from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: { findUnique: vi.fn(), count: vi.fn(async () => 0) },
    mentorship: { findUnique: vi.fn() },
    class: { findUnique: vi.fn() },
    webinar: { findUnique: vi.fn() },
  },
}));

vi.mock("../../lib/data/appointment-detail", () => ({
  readAppointmentDetail: vi.fn(),
}));

vi.mock("../../lib/booking/plan-owners", () => ({
  resolvePlanOwnerIds: vi.fn(() => ["consultant-1"]),
  resolvePrimaryPlanOwnerIds: vi.fn(() => ["consultant-1"]),
}));

import prisma from "../../lib/prisma";
import { readAppointmentDetail } from "../../lib/data/appointment-detail";
import { readAllocationRequest } from "../../lib/data/allocation-request";
import { readManageTimingsTarget } from "../../lib/data/manage-timings-target";
import { buildManageTimingsSubject } from "../../lib/scheduling/manage-timings-subject";
import { checkoutSchema, createCheckoutData } from "../../schemas/checkout";

const ALLOWED_SLOT_KEYS = [
  "appointmentId",
  "completionStatus",
  "deletedAt",
  "endsAt",
  "id",
  "isTentative",
  "startsAt",
];

const ATTENDEE_NAME = "Priya Attendee";
const RECORDING_URL = "https://recordings.example/private/session-1.mp4";

/** A slot exactly as `readAppointmentDetail` hands it over: relations and all. */
function pollutedSlot(id: string, startsAt: string) {
  return {
    id,
    appointmentId: `appt-${id}`,
    startsAt: new Date(startsAt),
    endsAt: new Date(new Date(startsAt).getTime() + 60 * 60 * 1000),
    isTentative: false,
    completionStatus: "SCHEDULED",
    completedAt: null,
    expertProfileId: "consultant-1",
    deletedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    meeting: {
      id: "session-1",
      endedAt: null,
      recordings: [
        {
          id: "rec-1",
          recordingUrl: RECORDING_URL,
          thumbnailUrl: "https://img.example/thumb.png",
        },
      ],
    },
  };
}

const mockReadAppointmentDetail = readAppointmentDetail as MockedFunction<
  typeof readAppointmentDetail
>;

describe("readManageTimingsTarget slot payload", () => {
  beforeEach(() => {
    mockReadAppointmentDetail.mockResolvedValue({
      appointment: {
        id: "appt-1",
        appointmentType: "CLASS",
        class: {
          id: "class-1",
          schedulingPeriodStartsAt: new Date("2026-08-01T00:00:00Z"),
          schedulingPeriodEndsAt: new Date("2026-11-01T00:00:00Z"),
          classPlan: { title: "Pottery", totalSessions: 24 },
        },
        // #1554 — the roster rides on the wrapper, not the rows.
        participants: [
          {
            userId: "user-1",
            role: "LEARNER",
            user: { name: ATTENDEE_NAME },
          },
        ],
        // #1554 — the whole programme is the one wrapper's rows.
        occurrences: [
          pollutedSlot("s1", "2026-08-03T05:00:00Z"),
          pollutedSlot("s2", "2026-08-10T05:00:00Z"),
        ],
      },
      // The read only ever touches the fields above; the real payload is far
      // wider and irrelevant to what this asserts.
    } as unknown as Awaited<ReturnType<typeof readAppointmentDetail>>);
  });

  /** The class's target: the timings page plans it. */
  async function classTarget() {
    const target = await readManageTimingsTarget("appt-1");
    if (target?.door !== "timings") throw new Error("not a timings target");
    return target;
  }

  it("carries the whole program's sessions through to the picker", async () => {
    const target = await classTarget();

    expect(target.appointment.slots?.map((slot) => slot.id)).toEqual([
      "s1",
      "s2",
    ]);
  });

  it("ships the five scheduling fields and nothing else", async () => {
    const target = await classTarget();

    expect(target.appointment.slots).toHaveLength(2);
    for (const slot of target.appointment.slots ?? []) {
      expect(Object.keys(slot).sort()).toEqual(ALLOWED_SLOT_KEYS);
    }
  });

  it("counts the buyers' seats, which gate the page", async () => {
    expect((await classTarget()).liveSeats).toBe(1);
  });

  it("leaks neither attendee PII nor recording URLs into the payload", async () => {
    const target = await readManageTimingsTarget("appt-1");

    // Whole-payload, not per-field: the point is that nothing anywhere in
    // what crosses the RSC boundary carries this.
    const serialized = JSON.stringify(target);
    expect(serialized).not.toContain(ATTENDEE_NAME);
    expect(serialized).not.toContain(RECORDING_URL);
    expect(serialized).not.toContain("thumbnailUrl");
  });
});

describe("readAllocationRequest slot payload", () => {
  const findUnique = prisma.consultation.findUnique as Mock;

  beforeEach(() => {
    findUnique.mockResolvedValue({
      id: "consultation-1",
      status: "PENDING",
      requestedBy: { userId: "user-1", user: { name: "Buyer" } },
      consultationPlan: {
        title: "Intro call",
        expertProfileId: "consultant-1",
        durationInHours: 1,
      },
      appointment: {
        occurrences: [
          {
            id: "s1",
            appointmentId: "appt-1",
            startsAt: new Date("2026-08-03T05:00:00Z"),
            endsAt: new Date("2026-08-03T06:00:00Z"),
            isTentative: true,
            completionStatus: "SCHEDULED",
            deletedAt: null,
          },
        ],
      },
    });
  });

  it("carries the request's requested times", async () => {
    const request = await readAllocationRequest(
      "consultation-1",
      "consultation",
    );

    expect(request?.slots).toHaveLength(1);
    expect(Object.keys(request!.slots[0]).sort()).toEqual(ALLOWED_SLOT_KEYS);
  });

  it("asks the database for those fields only, never the relations", async () => {
    await readAllocationRequest("consultation-1", "consultation");

    const { select } = findUnique.mock.calls[0][0];
    const slotArgs = select.appointment.select.occurrences;

    expect(Object.keys(slotArgs.select).sort()).toEqual(ALLOWED_SLOT_KEYS);
    expect(slotArgs.include).toBeUndefined();
  });

  it("counts a live released row as awaiting replacement", async () => {
    findUnique.mockResolvedValue({
      id: "consultation-1",
      status: "PENDING",
      requestedBy: { userId: "user-1", user: { name: "Buyer" } },
      consultationPlan: {
        title: "Intro call",
        expertProfileId: "consultant-1",
        durationInHours: 1,
      },
      appointment: {
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            completionStatus: "RESCHEDULED",
            deletedAt: null,
          },
        ],
      },
    });

    const request = await readAllocationRequest(
      "consultation-1",
      "consultation",
    );
    expect(request?.hasReleasedSlots).toBe(true);
  });

  it("ignores a tombstoned row that keeps its release flags", async () => {
    // Tombstoned rows keep isTentative + RESCHEDULED: without the deletedAt
    // check this history row reads as a live hold awaiting replacement and
    // disables the initial-allocation guard while confirmed slots exist.
    findUnique.mockResolvedValue({
      id: "consultation-1",
      status: "PENDING",
      requestedBy: { userId: "user-1", user: { name: "Buyer" } },
      consultationPlan: {
        title: "Intro call",
        expertProfileId: "consultant-1",
        durationInHours: 1,
      },
      appointment: {
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            completionStatus: "RESCHEDULED",
            deletedAt: new Date("2026-08-04T00:00:00Z"),
          },
        ],
      },
    });

    const request = await readAllocationRequest(
      "consultation-1",
      "consultation",
    );
    expect(request?.hasReleasedSlots).toBe(false);
  });

  it("misses cleanly when the id lives under the other product (canonical redirect relies on this)", async () => {
    // A consultation id queried as a subscription: the page tries the named
    // table first, then the other one, redirecting to ?type=<correct> — so
    // the miss must be a null, never a throw or a wrong-typed row.
    const subscriptionFindUnique = prisma.mentorship.findUnique as Mock;
    subscriptionFindUnique.mockResolvedValue(null);

    await expect(
      readAllocationRequest("consultation-1", "subscription"),
    ).resolves.toBeNull();
    expect(subscriptionFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "consultation-1" } }),
    );
  });
});

// #1766 — the subscription checkout page sends a START only; the window is
// the first cycle and the server derives it, so no client end travels.
describe("subscription checkout payload", () => {
  it("subscription payload carries start only", () => {
    const start = "2026-03-02T09:00:00.000Z";
    const payload = createCheckoutData({
      appointmentType: "MENTORSHIP",
      planId: "0196f0a0-0000-7000-8000-000000000001",
      paymentGateway: "RAZORPAY",
      schedulingPeriodStartsAt: start,
    });

    expect(payload.schedulingPeriodStartsAt).toBe(start);
    expect(payload.schedulingPeriodEndsAt).toBeUndefined();
    expect(checkoutSchema.safeParse(payload).success).toBe(true);
  });
});

// #1766 — the allocate page's window is the CURRENT CYCLE and its heading
// reads the entitlement; the reader derives both from the row's frozen
// `sessionsTotal`, the plan and the wrapper's rows.
describe("readAllocationRequest subscription entitlement", () => {
  const findUnique = prisma.mentorship.findUnique as Mock;
  const NOW = new Date("2026-03-02T09:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    findUnique.mockResolvedValue({
      id: "sub-1",
      status: "APPROVED",
      schedulingPeriodStartsAt: new Date("2026-02-02T00:00:00.000Z"),
      schedulingPeriodEndsAt: new Date("2026-02-08T23:59:59.999Z"),
      schedulingTimezone: "UTC",
      sessionsTotal: 12,
      sessionsRefunded: 0,
      requestedBy: { userId: "user-1", user: { name: "Buyer" } },
      mentorshipPlan: {
        title: "Intensive",
        expertProfileId: "consultant-1",
        sessionsPerWeek: 4,
        sessionDurationInHours: 1,
        durationInMonths: 3,
        // A plan edit after purchase: the frozen 12 must win.
        totalSessions: 16,
      },
      appointment: {
        occurrences: [1, 2, 3, 4]
          .map((day) => pollutedSlot(`s${day}`, `2026-02-0${day}T10:00:00Z`))
          .map((slot) => ({ ...slot, completionStatus: "COMPLETED" })),
      },
    });
  });

  afterEach(() => vi.useRealTimers());

  it("returns the next cycle's window and batch off the frozen entitlement", async () => {
    const request = await readAllocationRequest("sub-1", "subscription");

    expect(findUnique.mock.calls[0][0].select.sessionsTotal).toBe(true);
    expect(request?.totalSessions).toBe(12);
    expect(request?.entitlement?.completed).toBe(4);
    expect(request?.entitlement?.cycle.nextBatch).toBe(4);
    // The stored first-cycle period has lapsed: the window rolls to now.
    expect(request?.allowedStart).toEqual(NOW);
    // Half-open: the window ends at the midnight after the seventh day.
    expect(request?.allowedEnd?.toISOString()).toBe("2026-03-09T00:00:00.000Z");
  });
});

it("plans a class in the class's own zone, scheduled or not", async () => {
  const cls = {
    id: "class-1",
    schedulingTimezone: "America/New_York",
    classPlan: { title: "Cohort", expertProfileId: "consultant-1" },
  };
  vi.mocked(prisma.class.findUnique, { deep: true }).mockResolvedValueOnce(
    cls as never,
  );
  vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValueOnce({
    appointment: {
      appointmentType: "CLASS",
      class: cls,
      occurrences: [],
      participants: [],
    },
  } as never);
  for (const id of ["unscheduled-class-class-1", "appt-1"]) {
    const target = await readManageTimingsTarget(id);
    if (target?.door !== "timings") throw new Error("no timings target");
    const { subject } = buildManageTimingsSubject(
      "consultant-1",
      target.appointment,
    );
    expect(subject.schedulingTimezone).toBe("America/New_York");
  }
});
