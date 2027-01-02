/** @vitest-environment node */

/**
 * The Backlog's queue of bookings still live after a refund made outside the app covered their
 * payment: each row names the buyer, the amount and the booking, says what to do next, and links
 * the booking's Actions, the payment and its trace. The selection itself is pinned on real
 * Postgres in `__tests__/db/booking/refunded-live-booking-visibility.db.test.ts`.
 */

import { expect, it, vi } from "vitest";
const NOW = vi.hoisted(() => new Date("2026-11-23T10:00:00Z"));
const MIN = vi.hoisted(() => 60_000);

/** A Prisma double whose missing model or method throws instead of reading as absent. */
function strict<T extends object>(name: string, impl: T): T {
  return new Proxy(impl, {
    get(target, key) {
      if (typeof key === "symbol" || key === "then" || key in target) {
        return Reflect.get(target, key);
      }
      throw new Error(`Prisma double has no ${name}.${String(key)}`);
    },
  });
}

/** The selection's rows, oldest refund first: one refunded wholly outside the app, one partly. */
const mockSelected = vi.hoisted(() => [
  {
    id: "pay-1to1",
    refundedAt: new Date(NOW.getTime() - 90 * MIN),
    outsidePaise: BigInt(50_000),
  },
  {
    id: "pay-seat",
    refundedAt: new Date(NOW.getTime() - 30 * MIN),
    outsidePaise: BigInt(70_000),
  },
]);
const untitled = vi.hoisted(() => ({
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
}));
/** The rows the queue's payment `select` returns for them. */
const mockPayments = vi.hoisted(() => [
  {
    id: "pay-seat",
    amountPaise: 120_000,
    appointmentId: "appt-webinar",
    user: { name: null },
    appointment: {
      ...untitled,
      id: "appt-webinar",
      appointmentType: "WEBINAR",
      webinar: { webinarPlan: { title: "Tax basics" } },
    },
  },
  {
    id: "pay-1to1",
    amountPaise: 50_000,
    appointmentId: "appt-1to1",
    user: { name: "Asha Rao" },
    appointment: {
      ...untitled,
      id: "appt-1to1",
      appointmentType: "CONSULTATION",
      consultation: { consultationPlan: { title: "Career consult" } },
    },
  },
]);

const mockEmpty = vi.hoisted(
  () => (name: string) =>
    strict(name, {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    }),
);
const mockDb = vi.hoisted(() =>
  strict("prisma", {
    payment: strict("payment", {
      findMany: vi.fn(async (args: { where: { id?: { in: string[] } } }) =>
        args.where.id
          ? mockPayments.filter((p) => args.where.id?.in.includes(p.id))
          : [],
      ),
      count: vi.fn(async () => 0),
    }),
    expertPayout: mockEmpty("expertPayout"),
    organizationPayout: mockEmpty("organizationPayout"),
    organizationInvoice: mockEmpty("organizationInvoice"),
    dispute: mockEmpty("dispute"),
    refund: mockEmpty("refund"),
    webhookEvent: mockEmpty("webhookEvent"),
    emailOutbox: mockEmpty("emailOutbox"),
    notificationOutbox: mockEmpty("notificationOutbox"),
    parkedCapture: mockEmpty("parkedCapture"),
    walletTopUp: mockEmpty("walletTopUp"),
    // Two queues are selected in SQL; this one alone reads what was refunded outside the app.
    $queryRaw: vi.fn(async (query: { sql: string }) =>
      query.sql.includes("outsidePaise") ? mockSelected : [],
    ),
  }),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

import { readNeedsAttention } from "@/lib/backoffice/needs-attention";

it("says who was refunded what for which booking, how much outside the app, what to do, and links the booking's Actions", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const queues = await readNeedsAttention(NOW);
  expect(warn).not.toHaveBeenCalled();

  const queue = queues.find((q) => q.key === "refundedLiveBookings");
  expect(queue).toMatchObject({
    label: "Refunded, but the booking is still on",
  });
  expect(queue?.items).toEqual({
    total: 2,
    page: 1,
    rows: [
      {
        id: "pay-1to1",
        state:
          "Asha Rao was refunded ₹500.00 in full outside the app for Career consult, and the booking is still live. If it should end, cancel it from the booking's Actions; no further refund is due.",
        ageMs: 90 * MIN,
        attempts: null,
        lastError: null,
        links: [
          { label: "Booking", path: "appointments/appt-1to1" },
          { label: "Payment", path: "payments/pay-1to1" },
          { label: "Follow the money", path: "trace?kind=payment&id=pay-1to1" },
        ],
      },
      {
        id: "pay-seat",
        state:
          "A buyer was refunded ₹1,200.00 in full for Tax basics, ₹700.00 of it outside the app, and their seat is still confirmed. If the seat should end, ask the host to remove them; no further refund is due.",
        ageMs: 30 * MIN,
        attempts: null,
        lastError: null,
        links: [
          { label: "Booking", path: "appointments/appt-webinar" },
          { label: "Payment", path: "payments/pay-seat" },
          { label: "Follow the money", path: "trace?kind=payment&id=pay-seat" },
        ],
      },
    ],
  });
});
