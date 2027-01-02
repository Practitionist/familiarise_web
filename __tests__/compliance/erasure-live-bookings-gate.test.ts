/**
 * @vitest-environment node
 */

/**
 * An admin-processed erasure runs the live-booking check the self-serve delete
 * runs: a learner who still holds a plan, a consultation, a trial or a class or
 * webinar seat is refused with ERASURE_BLOCKED_ACTIVE_BOOKINGS, naming what is
 * live, and is never scrubbed. Erasure never cancels a booking itself.
 */

import { NOT_DRAFT_EVENT } from "@/utils/scheduling-engine/occupancyPolicy";
import { beforeEach, expect, it, vi } from "vitest";
const mockScrub = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      scrubbed: true,
      pseudonymousId: "pseudo-000000000000",
      affectedOrganizationIds: [] as string[],
      vendorFailures: [] as string[],
    };
  }),
);
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub")
    >("../fixtures/profile-files-erasure-stub"),
);
vi.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: vi.fn(),
}));
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
vi.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: vi.fn(async () => []),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../lib/api/organizations/seat-count", () => ({
  endMemberPlaces: vi.fn(async () => 0),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/collaborators/ending", () => ({
  endCollaborationsForUser: vi.fn(async () => []),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "admin_1", role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
}));
// The scrub itself has its own suites; this one pins the gate in front of it.
vi.mock("../../lib/compliance/erasure/scrub-user", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/scrub-user")
  >("../../lib/compliance/erasure/scrub-user")),
  scrubUser: () => mockScrub(),
}));

const live = vi.hoisted(() => ({
  consultations: 0,
  plans: 0,
  trials: 0,
  seats: 0,
  seatOrders: 0,
}));
/** What the user hosts as an expert; no expert profile unless `profile` is set. */
const hosted = vi.hoisted(() => ({ profile: false, trials: 0, underWay: 0 }));
type CountArgs = { where: Record<string, unknown> };
const mockSeatCount = vi.hoisted(() =>
  vi.fn(async (_args: { where: unknown }) => live.seats),
);
const mockSeatOrderCount = vi.hoisted(() =>
  vi.fn(async (_args: { where: unknown }) => live.seatOrders),
);
type Bound = Partial<Record<"lt" | "lte" | "gt" | "gte", Date>>;
type UnderWayWhere = {
  startsAt?: Bound;
  OR?: { startsAt: Bound }[];
  completionStatus?: unknown;
};
type OccurrencesSome = { occurrences: { some: { startsAt: Bound } } };
type WebinarWhere = { appointment: OccurrencesSome };
type CollaboratorWhere = {
  OR: { webinarPlan?: { webinars: { some: WebinarWhere } } }[];
};
const mockUnderWayCount = vi.hoisted(() =>
  vi.fn(async (_args: { where: UnderWayWhere }) => hosted.underWay),
);
const mockWebinarCount = vi.hoisted(() =>
  vi.fn(async (_args: { where: WebinarWhere }) => 0),
);
const mockCollaboratorCount = vi.hoisted(() =>
  vi.fn(async (_args: { where: CollaboratorWhere }) => 0),
);
vi.mock("../../lib/prisma", () => {
  const zero = { count: vi.fn(async () => 0) };
  const db = {
    __esModule: true,
    default: {
      // A completion is one transaction on the same double.
      $transaction: (fn: (tx: unknown) => unknown): unknown => fn(db.default),
      erasureRequest: {
        findUnique: vi.fn(async function () {
          return {
            id: "0193a8b2-0000-7000-8000-0000000000e1",
            userId: "learner-1",
            status: "PENDING",
          };
        }),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      },
      opsActionLog: {
        create: async () => ({ id: "audit" }),
        updateMany: async () => ({ count: 1 }),
      },
      vendorErasureOutbox: {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
        findMany: vi.fn(async () => []),
      },
      streamRevocationOutbox: { findMany: vi.fn(async () => []) },
      orgMembership: { findMany: vi.fn(async () => []) },
      expertPayout: zero,
      expertEarnings: zero,
      dispute: zero,
      organizationInvoice: zero,
      // The learner's own bookings name the requester; the hosted ones name the plan or the expert.
      consultation: {
        count: vi.fn(async ({ where }: CountArgs) =>
          "consultationPlan" in where ? 0 : live.consultations,
        ),
      },
      mentorship: {
        count: vi.fn(async ({ where }: CountArgs) =>
          "mentorshipPlan" in where ? 0 : live.plans,
        ),
      },
      trial: {
        count: vi.fn(async ({ where }: CountArgs) =>
          "expertProfileId" in where ? hosted.trials : live.trials,
        ),
      },
      expertProfile: {
        findFirst: vi.fn(async () =>
          hosted.profile ? { id: "expert-profile" } : null,
        ),
      },
      webinar: {
        count: (args: { where: WebinarWhere }) => mockWebinarCount(args),
      },
      class: zero,
      rescheduleRequest: zero,
      collaborator: {
        count: (args: { where: CollaboratorWhere }) =>
          mockCollaboratorCount(args),
      },
      // The paid-seat count names the event's sessions; the seat-order count does not.
      appointment: {
        count: (args: CountArgs) =>
          "occurrences" in args.where
            ? mockSeatCount(args)
            : mockSeatOrderCount(args),
      },
      appointmentOccurrence: {
        // An ended session awaiting its attendance check has its own database suite.
        count: async (args: { where: UnderWayWhere }) =>
          args.where.completionStatus === "SCHEDULED"
            ? 0
            : mockUnderWayCount(args),
      },
    },
  };
  return db;
});

import prisma from "../../lib/prisma";
import { eraseRequest } from "../fixtures/erasure-door";
import { hostedBookingsForUser } from "../../lib/booking/hosted-bookings";
import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";

const REQUEST_ID = "0193a8b2-0000-7000-8000-0000000000e1";
const process = () =>
  POST(eraseRequest(REQUEST_ID), {
    params: Promise.resolve({ id: REQUEST_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(live, {
    consultations: 0,
    plans: 0,
    trials: 0,
    seats: 0,
    seatOrders: 0,
  });
  Object.assign(hosted, { profile: false, trials: 0, underWay: 0 });
});

it("refuses an expert who still hosts a scheduled free trial, names it, and never scrubs", async () => {
  Object.assign(hosted, { profile: true, trials: 1 });

  const res = await process();

  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_APPOINTMENTS");
  expect(body.breakdown).toMatchObject({ trials: 1, consultations: 0 });
  expect(body.error).toContain("1 active trial");
  expect(body.error).toMatch(/cancel/i);
  expect(mockScrub).not.toHaveBeenCalled();
});

it("refuses an expert whose webinar or co-hosted session is under way, until it ends", async () => {
  Object.assign(hosted, { profile: true, underWay: 1 });

  const res = await process();

  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_APPOINTMENTS");
  expect(body.breakdown).toMatchObject({
    webinars: 0,
    collaborations: 0,
    sessionsUnderWay: 1,
  });
  expect(body.error).toContain("1 session under way");
  expect(mockScrub).not.toHaveBeenCalled();
  // A live session of no draft that has started and not ended, on a webinar the expert
  // hosts or on a webinar or class they co-host by an accepted invitation.
  const acceptedCoHost = {
    collaborators: {
      some: { expertProfileId: "expert-profile", status: "ACCEPTED" },
    },
  };
  expect(mockUnderWayCount).toHaveBeenCalledWith({
    where: {
      deletedAt: null,
      completionStatus: { in: ["SCHEDULED", "RESCHEDULED"] },
      endsAt: { gt: expect.any(Date) },
      OR: [
        {
          startsAt: { lt: expect.any(Date) },
          appointment: {
            deletedAt: null,
            ...NOT_DRAFT_EVENT,
            webinar: {
              webinarPlan: { expertProfileId: "expert-profile" },
            },
          },
        },
        {
          startsAt: { lte: expect.any(Date) },
          appointment: {
            deletedAt: null,
            ...NOT_DRAFT_EVENT,
            OR: [
              { webinar: { webinarPlan: acceptedCoHost } },
              { class: { classPlan: acceptedCoHost } },
            ],
          },
        },
      ],
    },
  });
});

it("counts a session that starts at the very instant of the check once, as host and as co-host", async () => {
  const START = new Date(Date.now() + 3_600_000);
  /** Whether a session starting at START satisfies a start-time bound, as the database would decide. */
  const startsWithin = (bound: Bound) =>
    Object.entries(bound).every(([op, at]) => {
      if (op === "lt") return START < at;
      if (op === "lte") return START <= at;
      return op === "gt" ? START > at : START >= at;
    });
  const underWayArm = (where: UnderWayWhere, arm: number) =>
    Number(startsWithin(where.OR?.[arm].startsAt ?? where.startsAt ?? {}));
  hosted.profile = true;

  mockWebinarCount.mockImplementationOnce(async ({ where }) =>
    Number(startsWithin(where.appointment.occurrences.some.startsAt)),
  );
  mockUnderWayCount.mockImplementationOnce(async ({ where }) =>
    underWayArm(where, 0),
  );
  const asHost = await hostedBookingsForUser(prisma, "expert-1", START);

  expect(asHost?.breakdown).toMatchObject({ webinars: 1, sessionsUnderWay: 0 });
  expect(asHost?.total).toBe(1);

  mockCollaboratorCount.mockImplementationOnce(async ({ where }) =>
    Number(
      startsWithin(
        where.OR[0].webinarPlan?.webinars.some.appointment.occurrences.some
          .startsAt ?? {},
      ),
    ),
  );
  mockUnderWayCount.mockImplementationOnce(async ({ where }) =>
    underWayArm(where, 1),
  );
  const asCoHost = await hostedBookingsForUser(prisma, "expert-1", START);

  expect(asCoHost?.breakdown).toMatchObject({
    collaborations: 0,
    sessionsUnderWay: 1,
  });
  expect(asCoHost?.total).toBe(1);
});

it("refuses a learner with a live plan, names it and the cancel door, and never scrubs", async () => {
  live.plans = 1;

  const res = await process();

  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_BOOKINGS");
  expect(body.counts).toEqual({
    activeConsultations: 0,
    activeMentorships: 1,
    activeTrials: 0,
    activeEventSeats: 0,
    openSeatOrders: 0,
  });
  expect(body.error).toContain("1 plan");
  expect(body.error).toMatch(/cancel/i);
  expect(mockScrub).not.toHaveBeenCalled();
});

it("refuses a learner who still holds a seat on a class or webinar until its last session ends", async () => {
  live.seats = 1;

  const res = await process();

  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.counts.activeEventSeats).toBe(1);
  expect(body.error).toContain("1 class or webinar seat");
  expect(mockScrub).not.toHaveBeenCalled();
  // A fulfilled learner seat on an event with a session ahead or under way.
  expect(mockSeatCount).toHaveBeenCalledWith({
    where: expect.objectContaining({
      OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
      participants: {
        some: expect.objectContaining({
          userId: "learner-1",
          role: "LEARNER",
        }),
      },
      occurrences: {
        some: {
          deletedAt: null,
          completionStatus: { in: ["SCHEDULED", "RESCHEDULED"] },
          endsAt: { gt: expect.any(Date) },
        },
      },
    }),
  });
});

it("refuses a learner whose class or webinar seat checkout is still awaiting payment", async () => {
  live.seatOrders = 1;

  const res = await process();

  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_BOOKINGS");
  expect(body.counts).toMatchObject({ activeEventSeats: 0, openSeatOrders: 1 });
  expect(body.error).toContain("1 class or webinar seat awaiting payment");
  expect(body.error).toContain("clears on its own");
  expect(mockScrub).not.toHaveBeenCalled();
  // A learner seat still HELD by a checkout whose order is unpaid and inside its window.
  expect(mockSeatOrderCount).toHaveBeenCalledWith({
    where: {
      deletedAt: null,
      OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
      participants: {
        some: {
          userId: "learner-1",
          role: "LEARNER",
          status: "HELD",
          payment: {
            is: {
              paymentStatus: "PENDING",
              OR: [
                { expiresAt: null },
                { expiresAt: { gte: expect.any(Date) } },
              ],
            },
          },
        },
      },
    },
  });
});

it("scrubs a learner with nothing live", async () => {
  const res = await process();

  expect(res.status).toBe(200);
  expect(mockScrub).toHaveBeenCalledTimes(1);
});
