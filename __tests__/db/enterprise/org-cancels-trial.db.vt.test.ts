/**
 * An organisation cancels a trial on its own plan, on real Postgres: the learner is
 * refunded in full whatever the notice, both sides are told once and nobody gets a
 * strike; everyone without `catalog.manage` in that organisation finds no trial; and a
 * cancel by the learner, the expert and the organisation at one moment is one cancel.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { MemberStatus, OrgRole } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { HOUR_MS } from "../booking/harness";
import { refundDoor, sessionUser } from "../booking/harness-edges.vt";
import { seedUser } from "../seed";
import {
  seedBookedTrial,
  seedOrgWithExpert,
  type SeededOrg,
} from "./harness-org";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).noFlushMock(),
);

/** While set, a cancel waits here until every racer has read the trial, so Postgres alone decides. */
const mockStart: { waitFor: number; waiting: (() => void)[] } = vi.hoisted(
  () => ({
    waitFor: 0,
    waiting: [],
  }),
);
vi.mock("../../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../../utils/appointmentlock")>(
    "../../../utils/appointmentlock",
  )),
  withAppointmentLock: async (_id: string, run: () => Promise<unknown>) => {
    if (mockStart.waitFor > 0) {
      await new Promise<void>((resolve) => {
        mockStart.waiting.push(resolve);
        if (mockStart.waiting.length === mockStart.waitFor) {
          mockStart.waiting.forEach((go) => go());
        }
      });
    }
    return run();
  },
}));

import { DELETE } from "../../../app/api/trials/[trialId]/route";
import { GET as previewRoute } from "../../../app/api/trials/[trialId]/cancel/preview/route";

const PRICE = 50_000;
const inTwoHours = () => new Date(Date.now() + 2 * HOUR_MS);

beforeEach(() => {
  mockStart.waitFor = 0;
  mockStart.waiting = [];
  refundDoor.refundBookingPayment.mockClear();
});

async function memberOf(
  org: SeededOrg,
  role: OrgRole,
  status: MemberStatus = "ACTIVE",
) {
  const { userId } = await seedUser();
  await prisma.orgMembership.create({
    data: { userId, organizationId: org.orgId, role, status },
  });
  return userId;
}

type Profiles = { expertProfileId?: string; learnerProfileId?: string };
const actAs = (userId: string, profiles: Profiles = {}) => {
  sessionUser.current = {
    id: userId,
    role: "USER",
    expertProfileId: null,
    learnerProfileId: null,
    ...profiles,
  };
};

const context = (trialId: string) => ({ params: Promise.resolve({ trialId }) });
const cancel = (trialId: string, confirmedRefundPaise: number) =>
  DELETE(
    new NextRequest(`http://localhost/api/trials/${trialId}`, {
      method: "DELETE",
      body: JSON.stringify({ confirmedRefundPaise }),
    }),
    context(trialId),
  );
const preview = (trialId: string) =>
  previewRoute(
    new Request(`http://localhost/api/trials/${trialId}/cancel/preview`),
    context(trialId),
  );

const statusOf = async (trialId: string) =>
  (await prisma.trial.findUniqueOrThrow({ where: { id: trialId } })).status;

const strikesOf = (org: SeededOrg) =>
  prisma.systemEvent.count({
    where: { correlationId: `expert-reliability:${org.host.expertProfileId}` },
  });

/** The side the booking page names for the cancel. */
async function cancelledBy(appointmentId: string) {
  const detail = await readAppointmentDetail(appointmentId);
  return detail?.appointment.statusHistory.find(
    (edge) => edge.toStatus === "CANCELLED",
  )?.by;
}

/** The cancel bells and emails staged for one person. */
async function toldOfCancel(userId: string) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.count({
      where: {
        workflowId: "trial-session-cancelled",
        recipients: { has: userId },
      },
    }),
    prisma.emailOutbox.count({
      where: { emailType: "TRIAL_CANCELLED", deliveryUserId: userId },
    }),
  ]);
  return { bells, emails };
}

it("a manager cancels a paid trial two hours before it starts: a full refund, both sides told once, no strike", async () => {
  const org = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId, inTwoHours(), {
    paidPaise: PRICE,
  });
  const manager = await memberOf(org, "MANAGER");
  actAs(manager);

  const quote = await preview(trial.trialId);
  expect(quote.status).toBe(200);
  expect(await quote.json()).toMatchObject({
    paid: true,
    refundPct: 100,
    estimatedRefundPaise: PRICE,
  });
  expect((await cancel(trial.trialId, PRICE)).status).toBe(200);

  expect(await statusOf(trial.trialId)).toBe("CANCELLED");
  const marked = await prisma.payment.findUniqueOrThrow({
    where: { id: trial.paymentId! },
    select: {
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedReason: true,
    },
  });
  expect(marked).toMatchObject({
    refundOwedKey: `trial-cancel:${trial.trialId}:${trial.paymentId}`,
    refundOwedReason: expect.stringContaining(", organisation-initiated)"),
  });
  expect(Number(marked.refundOwedPaise)).toBe(PRICE);
  expect(refundDoor.refundBookingPayment).toHaveBeenCalledTimes(1);

  for (const userId of [trial.learner.userId, org.host.userId]) {
    expect(await toldOfCancel(userId)).toEqual({ bells: 1, emails: 1 });
  }
  expect(await toldOfCancel(manager)).toEqual({ bells: 0, emails: 0 });
  expect(await strikesOf(org)).toBe(0);
  // The booking's own history names who did it.
  expect(
    await prisma.bookingStatusHistory.findMany({
      where: { entityId: trial.trialId, toStatus: "CANCELLED" },
      select: { actorUserId: true },
    }),
  ).toEqual([{ actorUserId: manager }]);
});

it("refuses everyone who does not manage the catalog of the organisation that owns the plan", async () => {
  const org = await seedOrgWithExpert();
  const payer = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId, undefined, {
    paidPaise: PRICE,
  });
  // The other organisation's money paid for the trial, which gives it no say over it.
  await prisma.appointment.update({
    where: { id: trial.appointmentId },
    data: { organizationId: payer.orgId },
  });
  await prisma.trial.update({
    where: { id: trial.trialId },
    data: { organizationId: payer.orgId },
  });
  await prisma.payment.update({
    where: { id: trial.paymentId! },
    data: { organizationId: payer.orgId },
  });

  const refused: [string, string][] = [
    ["the owner of the organisation that paid", payer.ownerUserId],
    ["a manager of another organisation", await memberOf(payer, "MANAGER")],
    ["a support member", await memberOf(org, "SUPPORT")],
    ["a suspended manager", await memberOf(org, "MANAGER", "SUSPENDED")],
    ["a former manager", await memberOf(org, "MANAGER", "REMOVED")],
  ];
  for (const [who, userId] of refused) {
    actAs(userId);
    expect([who, (await preview(trial.trialId)).status]).toEqual([who, 404]);
    expect([who, (await cancel(trial.trialId, PRICE)).status]).toEqual([
      who,
      404,
    ]);
  }
  expect(await statusOf(trial.trialId)).toBe("SCHEDULED");
  expect(refundDoor.refundBookingPayment).not.toHaveBeenCalled();
});

it("a manager who is also the trial's learner cancels at the learner's own refund", async () => {
  const org = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId, inTwoHours(), {
    paidPaise: PRICE,
  });
  await prisma.orgMembership.create({
    data: {
      userId: trial.learner.userId,
      organizationId: org.orgId,
      role: "MANAGER",
    },
  });
  actAs(trial.learner.userId, {
    learnerProfileId: trial.learner.learnerProfileId,
  });
  expect((await (await preview(trial.trialId)).json()).refundPct).toBeLessThan(
    100,
  );
});

it("a former expert who now runs the organisation cancels for it: no strike, and not in the expert's name", async () => {
  const org = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId, inTwoHours(), {
    paidPaise: PRICE,
  });
  await prisma.orgMembership.update({
    where: { id: org.memberId },
    data: { role: "MAINTAINER", persona: null, expertProfileId: null },
  });
  actAs(org.host.userId, { expertProfileId: org.host.expertProfileId });

  expect((await cancel(trial.trialId, PRICE)).status).toBe(200);
  expect(await strikesOf(org)).toBe(0);
  expect(await cancelledBy(trial.appointmentId)).toBe("OTHER");
});

it("the expert's own cancel is a strike and stays in their name", async () => {
  const org = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId);
  actAs(org.host.userId, { expertProfileId: org.host.expertProfileId });

  expect((await cancel(trial.trialId, 0)).status).toBe(200);
  expect(await strikesOf(org)).toBe(1);
  expect(await cancelledBy(trial.appointmentId)).toBe("CONSULTANT");
});

it("every answer of the two doors carries only the listed keys, and never the learner's notes", async () => {
  const org = await seedOrgWithExpert();
  const trial = await seedBookedTrial(org.host, org.orgId, undefined, {
    paidPaise: PRICE,
  });
  const notes = "Private question for the expert";
  await prisma.trial.update({
    where: { id: trial.trialId },
    data: { notes },
  });
  actAs(await memberOf(org, "MANAGER"));

  const quoteKeys = [
    "creditRestoresInFull",
    "currency",
    "estimatedRefundPaise",
    "fundingRail",
    "grossPaise",
    "hoursUntilNextSession",
    "lessEarlierRefunds",
    "paymentId",
    "prorated",
    "refundPct",
    "refundablePaise",
    "tierRefundPct",
  ];
  const quoted = await (await preview(trial.trialId)).json();
  const changed = await (await cancel(trial.trialId, 1)).json();
  const done = await (await cancel(trial.trialId, PRICE)).json();
  const again = await (await cancel(trial.trialId, PRICE)).json();

  expect(Object.keys(quoted).sort()).toEqual(
    [...quoteKeys, "expectedPaid", "freeBooking", "paid"].sort(),
  );
  expect(Object.keys(changed).sort()).toEqual(["code", "error", "quote"]);
  expect(Object.keys(changed.quote).sort()).toEqual(quoteKeys);
  expect(Object.keys(done).sort()).toEqual(["data", "refund"]);
  expect(done.data).toEqual({ id: trial.trialId, status: "CANCELLED" });
  expect(Object.keys(again).sort()).toEqual(["code", "error"]);
  expect(JSON.stringify([quoted, changed, done, again])).not.toContain(notes);
});

it("the learner, the expert and the organisation cancelling at once make one cancel and one refund", async () => {
  const org = await seedOrgWithExpert();
  // Far enough ahead that all three are quoted the same full refund.
  const trial = await seedBookedTrial(org.host, org.orgId, undefined, {
    paidPaise: PRICE,
  });
  const racers: [string, Profiles][] = [
    [
      trial.learner.userId,
      { learnerProfileId: trial.learner.learnerProfileId },
    ],
    [org.host.userId, { expertProfileId: org.host.expertProfileId }],
    [org.ownerUserId, {}],
  ];
  mockStart.waitFor = racers.length;

  const answers: Promise<Response>[] = [];
  for (const [userId, profiles] of racers) {
    actAs(userId, profiles);
    answers.push(cancel(trial.trialId, PRICE));
    // Each request reads who is asking before the next one changes it.
    await new Promise((resolve) => setImmediate(resolve));
  }
  const statuses = (await Promise.all(answers)).map((r) => r.status);

  expect(statuses.filter((s) => s === 200)).toHaveLength(1);
  expect(statuses.filter((s) => s === 409)).toHaveLength(2);
  expect(refundDoor.refundBookingPayment).toHaveBeenCalledTimes(1);
  expect(
    await prisma.bookingStatusHistory.count({
      where: { entityId: trial.trialId, toStatus: "CANCELLED" },
    }),
  ).toBe(1);
  // The learner is emailed about their own cancel too, and nobody hears twice.
  expect((await toldOfCancel(trial.learner.userId)).emails).toBe(1);
  expect((await toldOfCancel(org.host.userId)).bells).toBeLessThanOrEqual(1);
});
