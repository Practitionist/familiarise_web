/** @vitest-environment node */
/**
 * Support lets a member off an extra charge they have not paid, on real Postgres: nobody is asked or billed for it, the
 * booking and the expert's pay stand, money that still arrives goes back, and the staff refund limits and log hold.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type Booking,
  BOOKINGS,
  caseAbout,
  daysPass,
  paidLate,
  seen,
  type Unpaid,
  UNPAID_STATES,
  type UnpaidState,
} from "./harness-unpaid-charge";
import {
  cancelPlan,
  drop,
  endPlan,
  held,
  SESSION,
} from "./harness-extra-session";
import { pay, refund } from "./harness-member-charge";
import { booked, planOf, side } from "./harness-member-plan";
import { cancelAs, KINDS, learnerOf, moveFirst } from "./harness-member-paid";
import { POST as caseAction } from "../../../app/api/support/cases/[caseId]/actions/route";
import { WAIVED } from "../../../lib/payments/billing/overage-transitions";
import prisma from "../../../lib/prisma";
import {
  performCaseAction,
  readCaseResolution,
} from "../../../lib/support/case-actions";
import { rollingRefundPaise } from "../../../lib/support/money-policy";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { sessionUser } from "../booking/harness-session";
import { signInAs } from "../harness-operator";
import { caseVersion, seedUser } from "../seed";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyDoorsOpenMock(),
);
// The staff refund lock lives in Redis, which the database tier does not run.
vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
}));
runAsRegisteredPlatform();

let adminId: string;
beforeEach(async () => {
  adminId = await signInAs("ADMIN");
});

const REASON = "The expert came twenty minutes late";

/** An admin waives the charge from the case, as its page sends it; answers the response. */
async function waive(
  c: Unpaid,
  {
    expectedPaise = c.chargePaise,
    about = c,
  }: { expectedPaise?: number; about?: Unpaid } = {},
) {
  const caseId = await caseAbout(about);
  sessionUser.current = { id: adminId };
  const res = await caseAction(
    new NextRequest(`http://localhost/api/support/cases/${caseId}/actions`, {
      method: "POST",
      body: JSON.stringify({
        action: "WAIVE_CHARGE",
        clientActionId: randomUUID(),
        expectedUpdatedAt: await caseVersion(caseId),
        overageEventId: c.eventId,
        expectedPaise,
        reason: REASON,
      }),
    }),
    { params: Promise.resolve({ caseId }) },
  );
  return { caseId, status: res.status, body: await res.json() };
}

const cases = (Object.keys(BOOKINGS) as Booking[]).flatMap((booking) =>
  (Object.keys(UNPAID_STATES) as UnpaidState[])
    .filter(
      (state) =>
        state !== "lapsed and billed to the sponsor" ||
        booking.includes("invoice"),
    )
    .map((state) => [booking, state] as const),
);

it.each(cases)("%s, the charge %s", async (booking, state) => {
  const c = await BOOKINGS[booking].make();
  const before = await seen(c);
  await UNPAID_STATES[state](c);
  expect(await waive(c)).toMatchObject({ status: 200 });
  const waived = {
    ...before,
    status: "REVERSED",
    why: WAIVED,
    dated: true,
    asked: [],
    told: 1,
    holds: 0,
    sponsor: BOOKINGS[booking].sponsorPaise,
  };
  expect(await seen(c)).toEqual(waived);
  await daysPass(c);
  expect(await paidLate(c)).toBe(c.chargePaise);
  expect(await seen(c)).toEqual(waived);
});

it("a price the member was to pay whole, already on an issued invoice: the note carries no GST, so its ₹180.00 is named for an admin", async () => {
  const c = await BOOKINGS["a consultation the member pays whole"].make();
  await UNPAID_STATES["lapsed and billed to the sponsor"](c);
  expect(await waive(c)).toMatchObject({ status: 200 });
  expect(await seen(c)).toMatchObject({
    asked: [],
    told: 1,
    sponsor: 18_000,
    findings: [],
  });
  expect(
    await prisma.systemEvent.count({
      where: {
        message: { startsWith: "OVERAGE_ACCRUAL_INVOICED" },
        context: { path: ["parentPaymentId"], equals: c.parentId },
      },
    }),
  ).toBe(1);
});

describe("the booking goes on as if the member had paid", () => {
  it.each(["waived", "paid"] as const)(
    "the extra session of a mentorship is dropped and it ends: the sponsor bears the three held (%s)",
    async (how) => {
      const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
      if (how === "waived") expect((await waive(c)).status).toBe(200);
      else await pay(c, c.chargePaise);
      await held(planOf(c), 3);
      await drop(planOf(c));
      await endPlan(planOf(c));
      expect(await seen(c)).toMatchObject({
        status: "REVERSED",
        sponsor: 3 * SESSION,
        pay: 720_000,
        used: 3,
        past: 0,
        findings: [],
      });
    },
  );
  it("the expert cancels the mentorship: the sponsor gets everything back", async () => {
    const c = { ...(await booked("WALLET")), chargePaise: 335_400 };
    expect((await waive(c)).status).toBe(200);
    await cancelPlan(planOf(c), "expert");
    expect(await seen(c)).toMatchObject({
      why: WAIVED,
      told: 1,
      sponsor: 0,
      pay: 0,
      used: 0,
      past: 0,
      findings: [],
    });
  });
  it("the learner cancels ten hours before a consultation they were to pay whole: the expert keeps half", async () => {
    const booking = await KINDS.consultation(false);
    const c = { ...booking, eventId: booking.eventIdOfCharge };
    expect((await waive(c)).status).toBe(200);
    await moveFirst(booking, 10);
    await cancelAs(booking, learnerOf(booking));
    expect(await seen(c)).toMatchObject({
      asked: [],
      told: 1,
      sponsor: 0,
      pay: 40_000,
      findings: [],
    });
  });
});

it("after goodwill had used the sponsor's part up, the charge closes and nothing more comes off the sponsor", async () => {
  const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
  await UNPAID_STATES.lapsed(c);
  await refund(c, 1_300_000, "GOODWILL");
  const before = await seen(c);
  expect(await waive(c)).toMatchObject({ status: 200 });
  expect(await seen(c)).toMatchObject({
    asked: [],
    told: 1,
    sponsor: before.sponsor,
    past: 1,
    findings: [],
  });
});

it("the member pays at the moment it is waived: one of the two stands, never both", async () => {
  const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
  const [{ status }] = await Promise.all([waive(c), pay(c, c.chargePaise)]);
  const after = await seen(c);
  expect(after).toMatchObject({ asked: [], findings: [] });
  expect([after.status, (await side(c)).back]).toEqual(
    status === 200 ? ["REVERSED", c.chargePaise] : ["CHARGED", 0],
  );
});

describe("who may waive, and what is kept of it", () => {
  const staffWaives = async (c: Unpaid) => {
    const { userId } = await seedUser("STAFF");
    const caseId = await caseAbout(c);
    return performCaseAction(
      caseId,
      { userId, role: "STAFF" },
      {
        action: "WAIVE_CHARGE",
        clientActionId: randomUUID(),
        expectedUpdatedAt: await caseVersion(caseId),
        overageEventId: c.eventId,
        expectedPaise: c.chargePaise,
        reason: REASON,
      },
    );
  };
  it("a staff member up to ₹5,000.00 a charge, an admin above it", async () => {
    const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
    expect(await staffWaives(c)).toMatchObject({ movedPaise: 335_400 });
    // Two sessions past the limit, on one charge.
    const two = {
      ...(await booked("INVOICE", { cap: 2 })),
      chargePaise: 670_800,
    };
    await expect(staffWaives(two)).rejects.toMatchObject({
      code: "ADMIN_REQUIRED",
    });
    expect(await seen(two)).toMatchObject({ status: "PENDING", told: 0 });
    expect(await waive(two)).toMatchObject({ status: 200 });
  });
  it("is in the staff log and on the case, and counts toward the 24-hour limit", async () => {
    const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
    const { caseId } = await waive(c);
    const log = await prisma.opsActionLog.findFirstOrThrow({
      where: { targetKind: "OverageEvent", targetId: c.eventId },
    });
    expect(log).toMatchObject({
      action: "support.charge.waive",
      reason: REASON,
      after: { status: "SUCCEEDED", caseId, movedPaise: 335_400 },
    });
    expect(await rollingRefundPaise(prisma, adminId, new Date())).toBe(335_400);
    const shown = await readCaseResolution(caseId, {
      userId: adminId,
      role: "ADMIN",
    });
    expect(shown?.memberCharges).toEqual([
      {
        id: c.eventId,
        amountPaise: 335_400,
        waivedAt: expect.any(Date),
        reason: REASON,
      },
    ]);

    // The last write of the log row can fail after the waiver: the row still says why.
    await prisma.opsActionLog.update({
      where: { id: log.id },
      data: { after: { status: "REQUESTED", caseId } },
    });
    const unfinished = await readCaseResolution(caseId, {
      userId: adminId,
      role: "ADMIN",
    });
    expect(unfinished?.memberCharges).toMatchObject([{ reason: REASON }]);
  });
  it("not a charge that was paid, that changed since it was shown, or of another booking", async () => {
    const c = { ...(await booked("INVOICE")), chargePaise: 335_400 };
    const other = { ...(await booked("INVOICE")), chargePaise: 335_400 };
    expect(await waive(c, { about: other })).toMatchObject({
      status: 409,
      body: { code: "CHARGE_NOT_UNPAID" },
    });
    expect(await waive(c, { expectedPaise: 300_000 })).toMatchObject({
      status: 409,
      body: { code: "PREVIEW_CHANGED" },
    });
    await pay(c, c.chargePaise);
    expect(await waive(c)).toMatchObject({
      status: 409,
      body: { code: "CHARGE_NOT_UNPAID" },
    });
    expect(await seen(c)).toMatchObject({ status: "CHARGED", told: 0 });
    expect(await rollingRefundPaise(prisma, adminId, new Date())).toBe(0);
  });
});
