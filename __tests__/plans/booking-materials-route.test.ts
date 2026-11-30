/** @jest-environment node */
/**
 * GET /api/appointments/[appointmentId]/materials answers only the booking's
 * own people: a learner on another batch or another learner's 1:1 booking of
 * the same plan gets the stranger answer and none of the booking's session ids.
 */
import { GET } from "../../app/api/appointments/[appointmentId]/materials/route";
import { getSession } from "../../lib/auth-server";
import { readAppointmentDetail } from "../../lib/data/appointment-detail";
import prisma from "../../lib/prisma";

jest.mock("server-only", () => ({}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-server", () => ({ getSession: jest.fn() }));
jest.mock("../../lib/auth-helpers", () => ({
  isPrivileged: (role?: string) => role === "ADMIN",
}));
jest.mock("../../lib/data/appointment-detail", () => ({
  ...jest.requireActual("../../lib/data/appointment-detail"),
  readAppointmentDetail: jest.fn(),
  scopeAppointmentDetail: jest.fn(async (detail: unknown) => detail),
  viewerMayWithdrawReschedule: jest.fn(async () => false),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: jest.fn() },
    appointmentParticipant: { findUnique: jest.fn(async () => null) },
    membership: { findFirst: jest.fn(async () => null) },
    planMaterial: { findMany: jest.fn(), count: jest.fn(async () => 0) },
  },
}));

const plan = {
  consultantProfile: { id: "host-profile", userId: "host" },
  organizationId: null,
  collaborators: [
    { tier: "PRESENTER", consultantProfile: { userId: "cohost" } },
  ],
};

/** Batch A of a class plan; learner-a holds its live seat. */
const classBooking = {
  appointment: {
    id: "appt-a",
    appointmentType: "CLASS",
    organizationId: null,
    consultation: null,
    subscription: null,
    trial: null,
    webinar: null,
    class: { classPlan: plan },
    participants: [{ userId: "learner-a", role: "CONSULTEE" }],
    payment: [],
    rescheduleRequests: [],
  },
};

/** learner-1's booking on a 1:1 plan that learner-2 has also bought. */
const oneToOneBooking = {
  appointment: {
    id: "appt-1",
    appointmentType: "SUBSCRIPTION",
    organizationId: null,
    consultation: null,
    subscription: {
      requestedBy: { userId: "learner-1" },
      subscriptionPlan: { consultantProfile: { userId: "host" } },
    },
    trial: null,
    webinar: null,
    class: null,
    participants: [],
    payment: [],
    rescheduleRequests: [],
  },
};

const get = (appointmentId: string) =>
  GET(new Request(`http://localhost/api/appointments/${appointmentId}`), {
    params: Promise.resolve({ appointmentId }),
  });

const signIn = (id: string) =>
  jest.mocked(getSession).mockResolvedValue({ user: { id } } as never);

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(prisma.appointment.findFirst).mockImplementation((async (args: {
    where: { id: string };
  }) =>
    args.where.id === "appt-a"
      ? {
          consultation: null,
          subscription: null,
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
          subscription: { subscriptionPlanId: "sub-plan" },
          trial: null,
          webinar: null,
          class: null,
          occurrences: [{ id: "occ-1-1", ordinal: 1 }],
        }) as never);
  jest.mocked(prisma.planMaterial.findMany).mockResolvedValue([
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
    jest.mocked(readAppointmentDetail).mockResolvedValue(classBooking as never);
    signIn("learner-b");
    const res = await get("appt-a");
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ code: "FORBIDDEN" });
    expect(body).not.toContain("occ-a-1");
    expect(prisma.planMaterial.findMany).not.toHaveBeenCalled();
  });

  it("a learner with their own 1:1 booking on the plan cannot read another learner's booking", async () => {
    jest
      .mocked(readAppointmentDetail)
      .mockResolvedValue(oneToOneBooking as never);
    signIn("learner-2");
    const res = await get("appt-1");
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("occ-1-1");
    expect(prisma.planMaterial.findMany).not.toHaveBeenCalled();
  });

  it("an unknown booking reads not found", async () => {
    jest.mocked(readAppointmentDetail).mockResolvedValue(null);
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
    jest.mocked(readAppointmentDetail).mockResolvedValue(classBooking as never);
    signIn(userId);
    const res = await get("appt-a");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      materials: [{ id: "m-whole" }],
      sessions: [{ ordinal: 1, occurrenceId: "occ-a-1" }],
    });
  });

  it("the 1:1 booking's own learner still gets the materials", async () => {
    jest
      .mocked(readAppointmentDetail)
      .mockResolvedValue(oneToOneBooking as never);
    signIn("learner-1");
    const res = await get("appt-1");
    expect(res.status).toBe(200);
  });
});
