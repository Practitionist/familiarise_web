/**
 * @vitest-environment node
 */

/** The payment page's body: one joined statement, the rows behind "Where the money went", and no payer secrets. */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "staff-1", role: "STAFF" } },
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: (...args: unknown[]) => mockFindUnique(...args) },
  },
}));

import { GET } from "../../app/api/admin/payments/[paymentId]/route";

const read = (id: string) =>
  GET(new NextRequest(`http://test/api/admin/payments/${id}`), {
    params: Promise.resolve({ paymentId: id }),
  });

const keysDeep = (value: unknown): string[] =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([k, v]) => [k, ...keysDeep(v)])
    : [];

beforeEach(() => {
  mockFindUnique.mockReset();
});

it("reads the payment and everything it left behind in one joined statement", async () => {
  mockFindUnique.mockResolvedValue(null);
  const res = await read("0193a8b2-0000-7000-8000-0000000000b1");
  expect(res.status).toBe(404);
  expect(mockFindUnique).toHaveBeenCalledTimes(1);
  const args = mockFindUnique.mock.calls[0][0];
  expect(args.where).toEqual({ id: "0193a8b2-0000-7000-8000-0000000000b1" });
  expect(args.relationLoadStrategy).toBe("join");
  expect(Object.keys(args.select)).toEqual(
    expect.arrayContaining([
      "legs",
      "earnings",
      "consumerInvoice",
      "refunds",
      "disputes",
      "capturedAt",
    ]),
  );
  expect(args.select.earnings.select).toMatchObject({
    expertSharePaise: true,
    platformFeePaise: true,
    status: true,
    payout: { select: { id: true, status: true } },
  });
  expect(args.select.consumerInvoice.select.creditNotes.select).toMatchObject({
    creditNoteNumber: true,
    totalPaise: true,
  });
  // Lists read by position carry their order.
  expect(args.select.earnings.orderBy).toEqual({ createdAt: "asc" });
  expect(args.select.consumerInvoice.select.creditNotes.orderBy).toEqual({
    issuedAt: "asc",
  });
  const secrets = [
    "payerVpaHash",
    "payerPhoneHash",
    "clientIdempotencyKey",
    "refundOwedReason",
    "metadata",
    "failureReason",
    "internalNotes",
    "evidence",
  ];
  expect(keysDeep(args.select).filter((k) => secrets.includes(k))).toEqual([]);
});

it("names each earning's expert and keeps the booking's title", async () => {
  mockFindUnique.mockResolvedValue({
    id: "0193a8b2-0000-7000-8000-0000000000b1",
    amountPaise: 118_000,
    user: { id: "user-1", name: "Asha Rao", email: "a@example.test" },
    refunds: [],
    disputes: [],
    appointment: {
      id: "appt-1",
      appointmentType: "CONSULTATION",
      consultation: { consultationPlan: { title: "Career coaching" } },
      mentorship: null,
      webinar: null,
      class: null,
      trial: null,
    },
    earnings: [
      {
        id: "earn-1",
        expertProfileId: "profile-1",
        expertSharePaise: 80_000,
        platformFeePaise: 20_000,
        status: "PAID",
        expertProfile: {
          user: { id: "user-2", name: "Vikram Shah", email: "v@example.test" },
        },
        payout: { id: "payout-1", status: "COMPLETED" },
      },
    ],
  });
  const body = await (
    await read("0193a8b2-0000-7000-8000-0000000000b1")
  ).json();
  expect(body.booking).toEqual({
    id: "appt-1",
    type: "CONSULTATION",
    title: "Career coaching",
  });
  expect(body.appointment).toEqual({
    id: "appt-1",
    appointmentType: "CONSULTATION",
  });
  expect(body.earnings).toEqual([
    {
      id: "earn-1",
      expertProfileId: "profile-1",
      expertSharePaise: 80_000,
      platformFeePaise: 20_000,
      currency: "INR",
      status: "PAID",
      expert: { id: "user-2", name: "Vikram Shah", email: "v@example.test" },
      payout: { id: "payout-1", status: "COMPLETED" },
    },
  ]);
});
