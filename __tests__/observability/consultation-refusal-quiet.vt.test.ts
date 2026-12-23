/**
 * @vitest-environment node
 */

/** A typed refusal inside the approval transaction answers 409 without a Sentry capture; a fault still captures. */

import { beforeEach, expect, it, vi } from "vitest";
import "../fixtures/booking-patch-edges.vt";
import { NextRequest } from "next/server";
import { IllegalTransitionError } from "../../lib/enterprise/transitions";
import { BookingRuleError } from "../../lib/booking/booking-rule-error";

const ID = vi.hoisted(() => "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d");
const thrown = vi.hoisted(() => ({ current: new Error("unset") as Error }));
const party = vi.hoisted(() => ({
  expertProfile: { id: "cp-1", user: { id: "u-expert" } },
}));
const requestRow = vi.hoisted(() => () => ({
  id: ID,
  requestedById: "cee-1",
  requestedBy: { id: "cee-1", userId: "u-learner", user: { id: "u-learner" } },
  consultationPlan: party,
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: vi.fn(async () => requestRow()),
      findUniqueOrThrow: vi.fn(async () => requestRow()),
    },
    $transaction: vi.fn(async () => {
      throw thrown.current;
    }),
  },
}));
vi.mock("../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/route-auth-mock.vt")>(
      "../fixtures/route-auth-mock.vt",
    )
  ).routeAuthMock(() => ({
    id: "u-expert",
    role: "CONSULTANT",
    expertProfileId: "cp-1",
    learnerProfileId: null,
  })),
);
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => captureException(...a),
}));

import { PATCH } from "../../app/api/bookings/consultations/[consultationId]/route";

const reject = () =>
  PATCH(
    new NextRequest(`http://localhost/api/bookings/consultations/${ID}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "REJECTED" }),
    }),
    { params: Promise.resolve({ consultationId: ID }) } as never,
  );

beforeEach(() => captureException.mockClear());

it.each([
  [
    "an illegal transition",
    new IllegalTransitionError("Consultation", "REJECTED"),
  ],
  ["a booking rule", new BookingRuleError("ALREADY_REGISTERED", "Taken")],
])("answers %s with 409 and no capture", async (_n, error) => {
  thrown.current = error;
  const res = await reject();
  expect(res.status).toBe(409);
  expect(captureException).not.toHaveBeenCalled();
});

it("still captures a fault", async () => {
  thrown.current = new Error("db down");
  const res = await reject();
  expect(res.status).toBe(500);
  expect(captureException).toHaveBeenCalled();
});
