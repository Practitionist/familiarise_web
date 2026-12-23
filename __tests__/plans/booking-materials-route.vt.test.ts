/** @vitest-environment node */
/**
 * GET /api/appointments/[appointmentId]/materials answers only the booking's
 * own people: a learner on another batch or another learner's 1:1 booking of
 * the same plan gets the stranger answer and none of the booking's session ids.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../../app/api/appointments/[appointmentId]/materials/route";
import { getSession } from "../../lib/auth-server";
import { readAppointmentDetail } from "../../lib/data/appointment-detail";
import prisma from "../../lib/prisma";

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: (role?: string) => role === "ADMIN",
}));
vi.mock("../../lib/data/appointment-detail", async () => ({
  ...(await vi.importActual<typeof import("../../lib/data/appointment-detail")>(
    "../../lib/data/appointment-detail",
  )),
  readAppointmentDetail: vi.fn(),
  scopeAppointmentDetail: vi.fn(async (detail: unknown) => detail),
  viewerMayWithdrawReschedule: vi.fn(async () => false),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: vi.fn() },
    appointmentParticipant: { findUnique: vi.fn(async () => null) },
    orgMembership: { findFirst: vi.fn(async () => null) },
    planMaterial: { findMany: vi.fn(), count: vi.fn(async () => 0) },
  },
}));

const plan = {
  expertProfile: { id: "host-profile", userId: "host" },
  organizationId: null,
  collaborators: [{ tier: "PRESENTER", expertProfile: { userId: "cohost" } }],
};

/** Batch A of a class plan; learner-a holds its live seat. */
const classBooking = {
  appointment: {
    id: "appt-a",
    appointmentType: "CLASS",
    organizationId: null,
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: null,
    class: { classPlan: plan },
    participants: [{ userId: "learner-a", role: "LEARNER" }],
    payments: [],
    rescheduleRequests: [],
  },
};

/** learner-1's booking on a 1:1 plan that learner-2 has also bought. */
const oneToOneBooking = {
  appointment: {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    organizationId: null,
    consultation: null,
    mentorship: {
      requestedBy: { userId: "learner-1" },
      mentorshipPlan: { expertProfile: { userId: "host" } },
    },
    trial: null,
    webinar: null,
    class: null,
    participants: [],
    payments: [],
    rescheduleRequests: [],
  },
};

const get = (appointmentId: string) =>
  GET(new Request(`http://localhost/api/appointments/${appointmentId}`), {
    params: Promise.resolve({ appointmentId }),
  });

const signIn = (id: string) =>
  vi
    .mocked(getSession, { deep: true })
    .mockResolvedValue({ user: { id } } as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.appointment.findFirst, { deep: true }).mockImplementation(
    (async (args: { where: { id: string } }) =>
      args.where.id === "appt-a"
        ? {
            consultation: null,
            mentorship: null,
            trial: null,
            webinar: null,
            class: {
              id: "batch-a",
              classPlanId: "plan-1",
              classPlan: { totalSessions: 2, classContents: [] },
            },
            occurrences: [{ id: "occ-a-1", ordinal: 1 }],
          }
        : {
            consultation: null,
            mentorship: { mentorshipPlanId: "sub-plan" },
            trial: null,
            webinar: null,
            class: null,
            occurrences: [{ id: "occ-1-1", ordinal: 1 }],
          }) as never,
  );
  vi.mocked(prisma.planMaterial.findMany, { deep: true }).mockResolvedValue([
    {
      id: "m-whole",
      originalName: "Handout.pdf",
      mimeType: "application/pdf",
      fileSize: 10,
      description: null,
      isStorageMissing: false,
      sessionOrdinal: null,
      classId: null,
      webinarId: null,
    },
    {
      id: "m-s1",
      originalName: "Session one.pdf",
      mimeType: "application/pdf",
      fileSize: 10,
      description: null,
      isStorageMissing: false,
      sessionOrdinal: 1,
      classId: null,
      webinarId: null,
    },
  ] as never);
});

describe("a caller who is not on the booking", () => {
  it("a learner seated on another batch of the plan gets the stranger answer and no session ids", async () => {
    vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValue(
      classBooking as never,
    );
    signIn("learner-b");
    const res = await get("appt-a");
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ code: "FORBIDDEN" });
    expect(body).not.toContain("occ-a-1");
    expect(prisma.planMaterial.findMany).not.toHaveBeenCalled();
  });

  it("a learner with their own 1:1 booking on the plan cannot read another learner's booking", async () => {
    vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValue(
      oneToOneBooking as never,
    );
    signIn("learner-2");
    const res = await get("appt-1");
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("occ-1-1");
    expect(prisma.planMaterial.findMany).not.toHaveBeenCalled();
  });

  it("an unknown booking reads not found", async () => {
    vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValue(null);
    signIn("learner-a");
    const res = await get("appt-missing");
    expect(res.status).toBe(404);
  });
});

describe("the booking's own people", () => {
  it.each([
    ["its learner", "learner-a"],
    ["its host", "host"],
    ["an accepted co-host", "cohost"],
  ])("%s still gets the materials", async (_label, userId) => {
    vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValue(
      classBooking as never,
    );
    signIn(userId);
    const res = await get("appt-a");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      materials: [{ id: "m-whole" }],
      sessions: [{ ordinal: 1, occurrenceId: "occ-a-1" }],
    });
  });

  it("the 1:1 booking's own learner still gets the materials", async () => {
    vi.mocked(readAppointmentDetail, { deep: true }).mockResolvedValue(
      oneToOneBooking as never,
    );
    signIn("learner-1");
    const res = await get("appt-1");
    expect(res.status).toBe(200);
  });
});
