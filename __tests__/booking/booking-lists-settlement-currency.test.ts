/**
 * @jest-environment node
 */

/**
 * No Payment row stores a currency, yet every booking list names it on each
 * payment it returns. Stored rows go through each list's real query (projected
 * onto a mocked Prisma), so a reader that drops the key fails here.
 */

import { NextRequest } from "next/server";
import { projectRow } from "../fixtures/prisma-projection";
import {
  NOW,
  storedConsultation,
  storedPaidPlanAwaitingTimes,
  storedSeat,
} from "../fixtures/stored-bookings";

type Row = Record<string, unknown>;
const mockRows: Record<string, Row[]> = {};
const mockFind = (model: string) => (args: Row) =>
  Promise.resolve((mockRows[model] ?? []).map((r) => projectRow(r, args)));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (a: Row) => mockFind("appointment")(a),
      count: () => Promise.resolve((mockRows.appointment ?? []).length),
    },
    user: { findMany: () => Promise.resolve([]) },
    appointmentOccurrence: {
      findMany: () => Promise.resolve([]),
      groupBy: () => Promise.resolve([]),
    },
    learnerProfile: { findUnique: () => Promise.resolve({ userId: "u-l" }) },
    consultation: {
      findMany: (a: Row) => mockFind("consultation")(a),
      count: () => Promise.resolve((mockRows.consultation ?? []).length),
    },
    mentorship: {
      findMany: (a: Row) => mockFind("mentorship")(a),
      count: () => Promise.resolve((mockRows.mentorship ?? []).length),
    },
    webinar: { findMany: (a: Row) => mockFind("webinar")(a) },
    class: { findMany: (a: Row) => mockFind("class")(a) },
    trial: { findMany: (a: Row) => mockFind("trial")(a) },
  },
}));
jest.mock("@/lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));
jest.mock("@/lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: jest.fn(async () => ({
    session: { user: { id: "admin", role: "ADMIN" } },
  })),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  authorizeEventAccess: jest.fn(async () => null),
  forbiddenResponse: jest.fn(),
}));
jest.mock("@/lib/api/scope/caller-scope", () => ({
  bookingListOrgFilter: jest.fn(async () => ({ ok: true, where: {} })),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  eventMutationLimiter: {},
}));
jest.mock("@/actions/stream/chat/channel.action", () => ({
  createDirectMessageChannel: jest.fn(),
}));
jest.mock("@/utils/appointmentlock", () => ({}));
jest.mock("@/lib/booking/approve-request", () => ({}));
jest.mock("@/lib/booking/rejection-refund", () => ({}));
jest.mock("@/lib/booking/backup-interest", () => ({}));
jest.mock("@/lib/stream-logger", () => ({ streamLogger: {} }));
jest.mock("@/lib/stream-utils", () => ({ bookingOrgId: jest.fn() }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

import { readConsultantAppointmentsPage } from "@/lib/data/consultant-appointments";
import { readConsulteeEvents } from "@/lib/data/consultee-events-read";

/** The currency each payment of `rows` carries, read off the JSON as a client would. */
const currencies = (payments: unknown[] | undefined) =>
  JSON.parse(JSON.stringify(payments ?? [])).map(
    (p: { currency?: string }) => p.currency,
  );

beforeEach(() => {
  for (const key of Object.keys(mockRows)) delete mockRows[key];
});

it("the expert's appointments list names INR on each payment", async () => {
  const { consultation, appointment } = storedConsultation("APPROVED", "paid");
  mockRows.appointment = [{ ...appointment, consultation }];
  const page = await readConsultantAppointmentsPage({
    expertProfileId: "cp-1",
    scope: { kind: "personal" },
    now: NOW,
  } as Parameters<typeof readConsultantAppointmentsPage>[0]);
  expect(currencies(page.rows[0].payments)).toEqual(["INR"]);
});

it("the learner's events name INR on each booking kind's payment", async () => {
  const one = storedConsultation("APPROVED", "paid");
  const plan = storedPaidPlanAwaitingTimes();
  mockRows.consultation = [
    { ...one.consultation, appointment: one.appointment },
  ];
  mockRows.mentorship = [{ ...plan.mentorship, appointment: plan.appointment }];
  mockRows.webinar = [storedSeat("paid")];
  const events = await readConsulteeEvents("cee-1", { kind: "personal" });
  for (const list of [
    events.consultations,
    events.subscriptions,
    events.webinars,
  ]) {
    expect(currencies(list[0].appointment?.payments)).toEqual(["INR"]);
  }
});

it.each([
  [
    "consultations",
    "consultation",
    () => storedConsultation("APPROVED", "paid"),
  ],
  [
    "subscriptions",
    "mentorship",
    () => {
      const s = storedPaidPlanAwaitingTimes();
      return { consultation: s.mentorship, appointment: s.appointment };
    },
  ],
] as const)(
  "GET /api/bookings/%s names INR on each payment",
  async (path, model, seed) => {
    const { consultation, appointment } = seed();
    mockRows[model] = [{ ...consultation, appointment }];
    const { GET } = await import(`@/app/api/bookings/${path}/route`);
    const res = await GET(new NextRequest(`http://x/api/bookings/${path}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { appointment: { payments: unknown[] } | null }[];
    };
    expect(currencies(body.data[0].appointment?.payments)).toEqual(["INR"]);
  },
);
