/**
 * @jest-environment node
 */

/**
 * The read-only booking GET reads load their relation trees in one statement,
 * and every nested list a consumer reads first, or cuts with `take`, is
 * ordered. Each case runs the real route against a recording Prisma stub.
 */

import { NextRequest } from "next/server";
import { callsTo, resetRecording, rows } from "../fixtures/recording-prisma";
import { calendarLinks } from "@/lib/appointments/calendar-links";

type Caller = {
  id: string;
  role: string;
  consultantProfileId?: string;
  consulteeProfileId?: string;
};
let mockCaller: Caller;

jest.mock(
  "@/lib/prisma",
  () =>
    jest.requireActual("../fixtures/recording-prisma").recordingPrismaModule,
);
jest.mock("@/lib/auth-helpers", () => ({
  ...jest
    .requireActual("../fixtures/route-auth-mock")
    .routeAuthMock(() => mockCaller),
  authorizeEventAccess: async () => null,
}));
jest.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: async () => null,
  calendarLimiter: {},
  eventMutationLimiter: {},
  getClientIp: () => "203.0.113.7",
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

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
  consulteeProfileId: "ce1",
};
const expert: Caller = {
  id: "u2",
  role: "CONSULTANT",
  consultantProfileId: "cp1",
};
const admin: Caller = { id: "u3", role: "ADMIN" };

const oneToOne = {
  participants: [{ id: "seat-1" }],
  consultation: null,
  subscription: null,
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
    "subscription",
    "findUniqueOrThrow",
    () => subscriptionDetail(req("/x"), params("subscriptionId")),
    () =>
      (rows["subscription.findUniqueOrThrow"] = {
        requestedById: "ce9",
        subscriptionPlan: { consultantProfile: { id: "cp1" } },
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
    "expert's class list",
    expert,
    "class",
    "findMany",
    () => classList(req("/api/bookings/classes?consultantProfileId=cp1")),
  ],
  [
    "unfiltered class list",
    admin,
    "class",
    "findMany",
    () => classList(req("/api/bookings/classes")),
  ],
  [
    "expert's webinar list",
    expert,
    "webinar",
    "findMany",
    () => webinarList(req("/api/bookings/webinars?consultantProfileId=cp1")),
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

it.each([
  ["class", () => classList(req("/api/bookings/classes"))],
  ["webinar", () => webinarList(req("/api/bookings/webinars"))],
] as const)(
  "the learner's %s list keeps one statement per relation: its whole Payment rows carry a Decimal",
  async (model, run) => {
    mockCaller = learner;
    await run();
    const [read] = callsTo(model, "findMany");
    expect(read.args).not.toHaveProperty("relationLoadStrategy");
  },
);

type Tree = {
  include?: Record<string, Tree>;
  select?: Record<string, Tree>;
  orderBy?: unknown;
};

it("orders each nested list a consumer reads first or cuts with take", async () => {
  mockCaller = expert;
  await webinarList(req("/api/bookings/webinars?consultantProfileId=cp1"));
  mockCaller = admin;
  await webinarList(req("/api/bookings/webinars"));
  for (const { args } of callsTo("webinar", "findMany")) {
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
