/**
 * @vitest-environment node
 */

/**
 * What the Appointments search box finds: the booking a pasted `pay_` or
 * `order_` id paid for, a booking by its own id, and bookings by a plan title
 * or by anyone on them.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockCount = vi.hoisted(() => vi.fn(async (_args: unknown) => 0));
const mockFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown[]> => []),
);
const mockGroupBy = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown[]> => []),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: unknown) => mockFindMany(args),
      count: (args: unknown) => mockCount(args),
    },
    appointmentOccurrence: {
      groupBy: (args: unknown) => mockGroupBy(args),
    },
    user: { findMany: async () => [] },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "STAFF" } },
  }),
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/staff/appointments/route";
import { searchWhere } from "../../lib/data/staff-appointment-filters";

const UUID = "0193a8b2-5c4e-7abc-8def-0123456789ab";

beforeEach(() => vi.clearAllMocks());

/** The search condition the route put on the All tab's count and on the page of ids. */
async function searched(text: string) {
  const res = await GET(
    new NextRequest(
      `http://localhost/api/staff/appointments?tab=all&search=${encodeURIComponent(text)}`,
    ),
  );
  expect(res.status).toBe(200);
  type AllCount = { where: { AND: [{ AND: unknown[] }] } };
  const [search] = (mockCount.mock.calls.at(-1)?.[0] as AllCount).where.AND[0]
    .AND;
  // The page of ids is read from the sessions of exactly those bookings.
  expect(JSON.stringify(mockGroupBy.mock.calls[0][0])).toContain(
    JSON.stringify(search),
  );
  return search;
}

it("finds the booking a pasted pay_ id paid for, by exact match through its payment", async () => {
  expect(await searched("pay_ABC123")).toEqual({
    payments: { some: { gatewayPaymentId: "pay_ABC123" } },
  });
});

it("finds the booking a pasted order_ id paid for, by exact match through its payment", async () => {
  expect(await searched("order_XYZ789")).toEqual({
    payments: { some: { paymentIntent: "order_XYZ789" } },
  });
});

it("finds a booking by its own id, matched whole and never as a fragment", async () => {
  const search = (await searched(UUID.toUpperCase())) as { OR: unknown[] };
  expect(search.OR[0]).toEqual({ id: UUID });
  expect(JSON.stringify(search)).not.toMatch(/"id":\{"contains"/);
});

it("finds bookings by a plan title or by anyone on them, whatever the kind", () => {
  const text = { contains: "asha", mode: "insensitive" };
  const person = { OR: [{ name: text }, { email: text }] };
  const host = { expertProfile: { user: person } };
  const { OR } = searchWhere("asha") as { OR: unknown[] };
  expect(OR).toEqual(
    expect.arrayContaining([
      { consultation: { consultationPlan: { title: text } } },
      { consultation: { consultationPlan: host } },
      { consultation: { requestedBy: { user: person } } },
      { mentorship: { mentorshipPlan: host } },
      { mentorship: { requestedBy: { user: person } } },
      { webinar: { webinarPlan: host } },
      { class: { classPlan: host } },
      { trial: host },
      { trial: { learnerProfile: { user: person } } },
      // A webinar's or class's learners hold seats, so they are found there.
      { participants: { some: { user: person } } },
    ]),
  );
  // Free text is never compared against an id column or a gateway id.
  expect(JSON.stringify(OR)).not.toMatch(
    /"id":|gatewayPaymentId|paymentIntent/,
  );
});

it("reads an email that begins like a gateway id as a person, as the money lists do", () => {
  const search = JSON.stringify(searchWhere("pay_asha@example.test"));
  expect(search).toContain(
    '"email":{"contains":"pay_asha@example.test","mode":"insensitive"}',
  );
  expect(search).not.toContain("gatewayPaymentId");
});
