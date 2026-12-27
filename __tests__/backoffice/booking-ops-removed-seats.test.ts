/**
 * @vitest-environment node
 */

/**
 * The staff panel lists every seat a lift could open: a marked removal, a free
 * seat with no recorded leave, and an unmarked seat whose learner's conduct
 * removal still stands, paid or free, shown as a conduct removal.
 */

import { expect, it, vi } from "vitest";
const mockConduct = vi.hoisted(() => ({
  standing: true,
  type: "WEBINAR",
  // A free seat an organiser removed, on an event priced at `price` since.
  freeRemoved: false,
  price: 0,
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findUnique: vi.fn(async function () {
        return {
          id: "appt-1",
          appointmentType: mockConduct.type,
          classId: null,
          mentorshipId: null,
          occurrences: [],
          _count: { occurrences: 0 },
          payments: [],
          webinar: { webinarPlan: { pricePaise: mockConduct.price } },
          class: null,
          participants: [
            ...(mockConduct.freeRemoved
              ? [
                  {
                    id: "part-free",
                    user: { id: "u-free", name: "Daniel" },
                    removedByUserId: "host-1",
                    payment: {
                      paymentIntent: "free_1",
                      amountPaise: 0,
                      originalAmountPaise: 0,
                    },
                  },
                ]
              : []),
            {
              id: "part-paid",
              user: { id: "u-paid", name: "Dev" },
              removedByUserId: null,
              payment: {
                paymentIntent: "order_1",
                amountPaise: 50_000,
                originalAmountPaise: 50_000,
              },
            },
            {
              id: "part-left",
              user: { id: "u-left", name: "Riya" },
              removedByUserId: null,
              payment: {
                paymentIntent: "order_2",
                amountPaise: 50_000,
                originalAmountPaise: 50_000,
              },
            },
          ],
        };
      }),
    },
    bookingStatusHistory: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    supportCase: {
      findMany: vi.fn(async () => [
        { requesterUserId: "u-paid", decisions: [] },
      ]),
      findFirst: vi.fn(async () =>
        mockConduct.standing
          ? { id: "case-1", createdAt: new Date("2026-11-01T00:00:00Z") }
          : null,
      ),
    },
    supportCaseDecision: { findFirst: vi.fn(async () => null) },
    appointmentParticipant: {
      findUnique: vi.fn(async function () {
        return { id: "part-paid" };
      }),
    },
  },
}));

import { readBookingOps } from "@/lib/backoffice/booking-ops-read";

it("lists an unmarked paid seat whose conduct removal still stands, as a conduct removal", async () => {
  const view = await readBookingOps("appt-1");
  expect(view?.removedSeats).toEqual([
    {
      userId: "u-paid",
      name: "Dev",
      removal: "CONDUCT",
      paidSeat: true,
      conductCase: "UNDECIDED",
    },
  ]);
});

it("leaves an unmarked paid seat out once its conduct removal no longer stands", async () => {
  mockConduct.standing = false;
  const view = await readBookingOps("appt-1");
  expect(view?.removedSeats).toEqual([]);
});

it("lists no learner row of a 1:1 booking, whatever its case or history", async () => {
  Object.assign(mockConduct, { standing: true, type: "CONSULTATION" });
  const view = await readBookingOps("appt-1");
  expect(view?.removedSeats).toEqual([]);
});

it("offers a free seat on an event since priced the support path, as checkout would refuse its rejoin", async () => {
  Object.assign(mockConduct, {
    standing: false,
    type: "WEBINAR",
    freeRemoved: true,
    price: 50_000,
  });
  const view = await readBookingOps("appt-1");
  expect(view?.removedSeats).toEqual([
    expect.objectContaining({ userId: "u-free", paidSeat: true }),
  ]);
});

it("keeps a free seat on a still-free event free", async () => {
  Object.assign(mockConduct, {
    standing: false,
    type: "WEBINAR",
    freeRemoved: true,
    price: 0,
  });
  const view = await readBookingOps("appt-1");
  expect(view?.removedSeats).toEqual([
    expect.objectContaining({ userId: "u-free", paidSeat: false }),
  ]);
});
