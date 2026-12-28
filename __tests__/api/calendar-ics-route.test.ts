/**
 * @vitest-environment node
 */

// The signed .ics link: a paid, unrefunded seat only, one 404 for every refusal, no video link.

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  calendarLimiter: {},
  getClientIp: () => "203.0.113.7",
}));
const findUnique = vi.hoisted(() => vi.fn());
const seats: Row[] = vi.hoisted(() => []);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findUnique: (...a: unknown[]) => findUnique(...a) },
    // Predicate-aware, so the seat query's paid-seat filter is really applied.
    appointmentParticipant: {
      findFirst: async ({ where }: { where: Where }) =>
        seats.find((row) => matchesWhere(row, where)) ?? null,
    },
  },
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/calendar/[appointmentId]/route";
import { calendarLinks } from "../../lib/appointments/calendar-links";
import { matchesWhere, type Row, type Where } from "../fixtures/mem-db";

function paidSeat(refunds: { amountPaise: number; status: string }[]) {
  return {
    appointmentId: "appt-1",
    userId: "buyer",
    role: "LEARNER",
    status: "CONFIRMED",
    paymentId: "pay-1",
    payment: {
      paymentStatus: "SUCCEEDED",
      amountPaise: 118_000,
      paymentIntent: "order_1",
      refunds,
    },
  };
}

const startsAt = new Date(Date.now() + 48 * 3600_000);
const links = calendarLinks({
  appointmentId: "appt-1",
  userId: "buyer",
  title: "Deep work",
  startsAt,
});

/** The booking's one session, as its row reads. */
const session = (over: object = {}) => ({
  id: "occ-1",
  ordinal: 1,
  startsAt,
  endsAt: null,
  updatedAt: new Date("2026-12-01T10:00:00Z"),
  isTentative: false,
  completionStatus: "SCHEDULED",
  deletedAt: null,
  ...over,
});

function get(url: string, appointmentId = "appt-1") {
  return GET(new NextRequest(url), {
    params: Promise.resolve({ appointmentId }),
  });
}

beforeEach(() => {
  seats.splice(0, seats.length, paidSeat([]));
  findUnique.mockReset();
  findUnique.mockResolvedValue({
    appointmentType: "WEBINAR",
    consultation: null,
    mentorship: null,
    webinar: { webinarPlan: { title: "Deep work" } },
    class: null,
    trial: null,
    occurrences: [session()],
  });
});

it("serves the paid seat's sessions with the dashboard link and nothing else", async () => {
  const res = await get(links!.icsUrl);
  const body = await res.text();

  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("content-type")).toContain("text/calendar");
  expect(body).toContain("SUMMARY:Deep work");
  expect(body).toContain("/dashboard/go/auto/appointments/appt-1");
  expect(body).not.toMatch(/meetings|stream|buyer/i);
  expect(links!.googleUrl).toContain("calendar.google.com");
});

it("answers a bad token, another booking and an unpaid seat with the same 404", async () => {
  const url = links!.icsUrl;
  const tampered = url.slice(0, -1) + (url.endsWith("0") ? "1" : "0");
  const responses = [await get(tampered), await get(links!.icsUrl, "appt-2")];
  seats.splice(0, seats.length, {
    ...paidSeat([]),
    status: "HELD",
    payment: { ...paidSeat([]).payment, paymentStatus: "PENDING" },
  });
  responses.push(await get(links!.icsUrl));
  findUnique.mockResolvedValue(null);
  responses.push(await get(links!.icsUrl));

  for (const res of responses) {
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.text()).toBe("Not found");
  }
});

it.each([
  [
    "a full refund still pending",
    [{ amountPaise: 118_000, status: "PENDING" }],
    404,
  ],
  [
    "a completed full refund",
    [{ amountPaise: 118_000, status: "SUCCEEDED" }],
    404,
  ],
  ["a partial refund", [{ amountPaise: 50_000, status: "SUCCEEDED" }], 200],
])("answers %s with %i", async (_label, refunds, status) => {
  seats.splice(0, seats.length, paidSeat(refunds));
  expect((await get(links!.icsUrl)).status).toBe(status);
});

it("keeps serving a genuinely free seat", async () => {
  seats.splice(0, seats.length, {
    ...paidSeat([]),
    paymentId: null,
    payment: null,
  });
  expect((await get(links!.icsUrl)).status).toBe(200);
});

it("serves an extra session to a paid seat of its class, under the class's title", async () => {
  const extra = calendarLinks({
    appointmentId: "extra-1",
    userId: "buyer",
    title: "Algebra",
    startsAt,
  });
  findUnique.mockResolvedValue({
    appointmentType: "EXTRA_SESSION",
    consultation: null,
    mentorship: null,
    webinar: null,
    class: null,
    trial: null,
    extraOf: {
      id: "appt-1",
      mentorship: null,
      class: { classPlan: { title: "Algebra" } },
    },
    occurrences: [session()],
  });

  const res = await get(extra!.icsUrl, "extra-1");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("SUMMARY:Algebra");

  // Once the class seat is refunded, the extra is gone with it.
  seats.splice(
    0,
    seats.length,
    paidSeat([{ amountPaise: 118_000, status: "SUCCEEDED" }]),
  );
  expect((await get(extra!.icsUrl, "extra-1")).status).toBe(404);
});

it.each(["CANCELLED", "REFUNDED"])(
  "gives a seat that became %s the file that takes the session out again",
  async (status) => {
    const updatedAt = new Date("2026-12-20T10:00:00Z");
    seats.splice(0, seats.length, { ...paidSeat([]), status, updatedAt });

    const res = await get(links!.icsUrl);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("METHOD:CANCEL");
    expect(body).toContain("UID:occ-1@familiarise");
    expect(body).toContain("STATUS:CANCELLED");
    expect(body).toContain(`SEQUENCE:${updatedAt.getTime() / 1000}`);
  },
);
