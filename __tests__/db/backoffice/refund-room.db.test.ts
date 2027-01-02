/**
 * GET /api/backoffice/refund-room on real Postgres, behind the real auth gate: the room it reports is the one the
 * refund doors enforce, to the paisa. An admin has none to report and a learner is refused.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { signedIn } from "../harness-signed-in";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import {
  refundedPaise,
  refundOnRowsEachTest,
} from "../booking/harness-refunds";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers.js", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { GET } from "../../../app/api/backoffice/refund-room/route";
import { POST as setOutcomeDoor } from "../../../app/api/admin/sessions/[occurrenceId]/outcome/route";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
const PER_PAYMENT = 500_000;
const ROLLING = 3_000_000;

const signInAs = async (role: "ADMIN" | "STAFF" | "USER") => {
  const { userId } = await seedUser(role);
  signedIn.current = { id: userId, role };
};

const read = async () => {
  const response = await GET();
  return { status: response.status, body: await response.json() };
};

const room = (roomPaise: number) => ({
  status: 200,
  body: {
    room: {
      roomPaise,
      rollingPaise: ROLLING,
      perPaymentPaise: PER_PAYMENT,
      currency: "INR",
    },
  },
});

/** A finished consultation the buyer paid `amount` for. */
async function endedConsultation(amount: number) {
  const endsAt = new Date(Date.now() - DAY_MS);
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
    {
      status: "APPROVED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null, amount },
    },
  );
  const paymentId = booking.payment!.id;
  await prisma.payment.update({
    where: { id: paymentId },
    data: { createdAt: new Date(endsAt.getTime() - 3 * DAY_MS) },
  });
  return { ...booking, paymentId };
}

/** The expert was absent: the real door refunds the whole payment at once. */
async function refundWhole(amount: number) {
  const booking = await endedConsultation(amount);
  const response = await setOutcomeDoor(
    new NextRequest("https://db-tier.invalid/api", {
      method: "POST",
      body: JSON.stringify({
        reason: "Checked with both sides",
        outcome: "HOST_ABSENT",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({ occurrenceId: booking.occurrenceId }) },
  );
  const { code } = (await response.json()) as { code?: string };
  return {
    status: response.status,
    code,
    refunded: await refundedPaise(booking.paymentId),
  };
}

beforeEach(() => {
  signedIn.current = null;
});

describe("what staff may still refund themselves", () => {
  it("falls with each real refund and is exactly what the next one is held to", async () => {
    await signInAs("STAFF");
    expect(await read()).toEqual(room(ROLLING));

    for (let i = 0; i < 5; i += 1) {
      expect((await refundWhole(PER_PAYMENT)).status).toBe(200);
    }
    expect((await refundWhole(300_000)).status).toBe(200);
    expect(await read()).toEqual(room(200_000));

    // One paisa over the reported room is refused with nothing refunded.
    expect(await refundWhole(200_001)).toEqual({
      status: 403,
      code: "STAFF_DAILY_LIMIT",
      refunded: 0,
    });
    expect(await read()).toEqual(room(200_000));
    // Exactly the reported room passes, and leaves none.
    expect((await refundWhole(200_000)).refunded).toBe(200_000);
    expect(await read()).toEqual(room(0));
  });

  it("is each member's own", async () => {
    await signInAs("STAFF");
    expect((await refundWhole(PER_PAYMENT)).status).toBe(200);
    expect(await read()).toEqual(room(ROLLING - PER_PAYMENT));
    await signInAs("STAFF");
    expect(await read()).toEqual(room(ROLLING));
  });
});

describe("who may read it", () => {
  it("tells an admin there is no limit", async () => {
    await signInAs("ADMIN");
    expect(await read()).toEqual({ status: 200, body: { room: null } });
  });

  it("refuses a learner, and a signed-out caller", async () => {
    await signInAs("USER");
    expect(await read()).toMatchObject({
      status: 403,
      body: { code: "FORBIDDEN" },
    });
    signedIn.current = null;
    expect((await read()).status).toBe(401);
  });
});
