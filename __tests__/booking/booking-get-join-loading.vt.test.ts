/**
 * @vitest-environment node
 */

/**
 * The read-only booking GET reads load their relation trees in one statement,
 * and every nested list a consumer reads first, or cuts with `take`, is
 * ordered. Each case runs the real route against a recording Prisma stub.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { callsTo, resetRecording, rows } from "../fixtures/recording-prisma.vt";
import { calendarLinks } from "@/lib/appointments/calendar-links";

type Caller = {
  id: string;
  role: string;
  expertProfileId?: string;
  learnerProfileId?: string;
};
let mockCaller: Caller;

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma.vt")>(
        "../fixtures/recording-prisma.vt",
      )
    ).recordingPrismaModule,
);
vi.mock("@/lib/auth-helpers", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/route-auth-mock.vt")>(
      "../fixtures/route-auth-mock.vt",
    )
  ).routeAuthMock(() => mockCaller),
  authorizeEventAccess: async () => null,
}));
vi.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: async () => null,
  calendarLimiter: {},
  eventMutationLimiter: {},
  getClientIp: () => "203.0.113.7",
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { GET as classDetail } from "@/app/api/bookings/classes/[classId]/route";
import { GET as webinarDetail } from "@/app/api/bookings/webinars/[webinarId]/route";
import { GET as subscriptionDetail } from "@/app/api/bookings/subscriptions/[subscriptionId]/route";
import { GET as appointmentDetail } from "@/app/api/scheduling/appointments/[appointmentId]/route";
import { GET as classList } from "@/app/api/bookings/classes/route";
import { GET as webinarList } from "@/app/api/bookings/webinars/route";
import { GET as cancelPreview } from "@/app/api/appointments/[appointmentId]/cancel/preview/route";
import { GET as calendar } from "@/app/api/calendar/[appointmentId]/route";

const ID = "11111111-1111-4111-8111-111111111111";
const req = (path: string) => new NextRequest(`http://localhost${path}`);
const params = <K extends string>(key: K) => ({
  params: Promise.resolve({ [key]: ID } as Record<K, string>),
});

const learner: Caller = {
  id: "u1",
  role: "CONSULTEE",
  learnerProfileId: "ce1",
};
const expert: Caller = {
  id: "u2",
  role: "CONSULTANT",
  expertProfileId: "cp1",
};
const admin: Caller = { id: "u3", role: "ADMIN" };

const oneToOne = {
  participants: [{ id: "seat-1" }],
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
};
const icsUrl = () =>
  calendarLinks({
    appointmentId: ID,
    userId: "u1",
    title: "Session",
    startsAt: new Date(Date.now() + 3_600_000),
  })!.icsUrl;

type Case = [
  string,
  Caller,
  string,
  string,
  () => Promise<unknown>,
  (() => void)?,
];
const reads: Case[] = [
  [
    "class detail",
    learner,
    "class",
    "findUniqueOrThrow",
    () => classDetail(req("/x"), params("classId")),
  ],
  [
    "webinar detail",
    learner,
    "webinar",
    "findUniqueOrThrow",
    () => webinarDetail(req("/x"), params("webinarId")),
  ],
  [
    "subscription detail",
    expert,
    "mentorship",
    "findUniqueOrThrow",
    () => subscriptionDetail(req("/x"), params("subscriptionId")),
    () =>
      (rows["mentorship.findUniqueOrThrow"] = {
        requestedById: "ce9",
        mentorshipPlan: { expertProfile: { id: "cp1" } },
      }),
  ],
  [
    "appointment detail and its access check",
    learner,
    "appointment",
    "findUnique",
    () => appointmentDetail(req("/x"), params("appointmentId")),
    () => (rows["appointment.findUnique"] = oneToOne),
  ],
  [
    "learner's class list",
    learner,
    "class",
    "findMany",
    () => classList(req("/api/bookings/classes")),
  ],
  [
    "expert's class list",
    expert,
    "class",
    "findMany",
    () => classList(req("/api/bookings/classes?expertProfileId=cp1")),
  ],
  [
    "unfiltered class list",
    admin,
    "class",
    "findMany",
    () => classList(req("/api/bookings/classes")),
  ],
  [
    "learner's webinar list",
    learner,
    "webinar",
    "findMany",
    () => webinarList(req("/api/bookings/webinars")),
  ],
  [
    "expert's webinar list",
    expert,
    "webinar",
    "findMany",
    () => webinarList(req(`/api/bookings/webinars?expertProfileId=cp1`)),
  ],
  [
    "unfiltered webinar list",
    admin,
    "webinar",
    "findMany",
    () => webinarList(req("/api/bookings/webinars")),
  ],
  [
    "cancel preview",
    learner,
    "appointment",
    "findUnique",
    () => cancelPreview(req("/x"), params("appointmentId")),
  ],
  [
    "calendar file",
    learner,
    "appointment",
    "findFirst",
    () => calendar(new NextRequest(icsUrl()), params("appointmentId")),
    () => (rows["appointmentParticipant.findFirst"] = { payment: null }),
  ],
];

beforeEach(resetRecording);

it.each(
  reads.map(
    ([name, caller, model, method, run, arrange]) =>
      [name, caller, model, method, run, arrange ?? (() => undefined)] as const,
  ),
)(
  "%s reads its relation tree in one joined statement",
  async (_name, caller, model, method, run, arrange) => {
    mockCaller = caller;
    arrange();
    await run();
    const matching = callsTo(model, method);
    expect(matching.length).toBeGreaterThan(0);
    for (const call of matching) {
      expect(call.args).toEqual(
        expect.objectContaining({ relationLoadStrategy: "join" }),
      );
    }
  },
);

type Tree = {
  include?: Record<string, Tree>;
  select?: Record<string, Tree>;
  orderBy?: unknown;
};

it("orders each nested list a consumer reads first or cuts with take", async () => {
  mockCaller = expert;
  await webinarList(req("/api/bookings/webinars?expertProfileId=cp1"));
  mockCaller = admin;
  await webinarList(req("/api/bookings/webinars"));
  mockCaller = learner;
  await webinarList(req("/api/bookings/webinars"));
  await classList(req("/api/bookings/classes"));
  for (const { args } of [
    ...callsTo("webinar", "findMany"),
    ...callsTo("class", "findMany"),
  ]) {
    const appointment = (args as Tree).include!.appointment;
    expect(appointment.include!.occurrences.orderBy).toEqual({
      startsAt: "asc",
    });
  }

  mockCaller = learner;
  rows["appointment.findUnique"] = oneToOne;
  await appointmentDetail(req("/x"), params("appointmentId"));
  const [access] = callsTo("appointment", "findUnique");
  expect((access.args as Tree).select!.participants.orderBy).toEqual({
    id: "asc",
  });
});
