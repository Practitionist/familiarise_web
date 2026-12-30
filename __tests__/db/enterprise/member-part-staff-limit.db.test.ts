/**
 * ₹5,000.00 on one payment is a staff member's limit at every door that gives a member money back beside their
 * sponsor organisation's refund, on real Postgres: the member's own payment is judged by itself, the 24-hour count
 * takes both amounts, and an admin sends what is above.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { drop, held, scheduled, standing } from "./harness-extra-session";
import {
  book,
  type CheckoutBody,
  poolMember,
} from "./harness-mentorship-limit";
import { runPlatformCancel } from "../../../app/api/staff/appointments/platform-cancel";
import { removeWithinStaffLimit } from "../../../lib/backoffice/seat-removal-limit";
import {
  decideWithinStaffLimit,
  previewSessionDecision,
} from "../../../lib/backoffice/session-refund-limit";
import { shownQuoteBody } from "../../../lib/appointments/cancel-requote";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import prisma from "../../../lib/prisma";
import {
  assertCaseRefundReviewable,
  performCaseAction,
  quoteCaseRefund,
} from "../../../lib/support/case-actions";
import { rollingRefundPaise } from "../../../lib/support/money-policy";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { previewedCancel } from "../booking/harness-cancel-quote";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { shownSeatTerms } from "../booking/harness-seat-leave";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { type Charge, planOf, side, withCharge } from "./harness-member-plan";
import { addressedOrg, pay } from "./harness-member-charge";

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

runAsRegisteredPlatform();

const LIMIT = 500_000;
type Role = "STAFF" | "ADMIN";
/** Which side of ₹5,000.00 the member's part falls, by at most ₹2.00. */
type Side = "under" | "over";

let operator: { userId: string; role: Role };
const as = async (role: Role) => {
  const { userId } = await seedUser(role);
  operator = { userId, role };
  sessionUser.current = {
    id: userId,
    role,
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    name: "Ops",
  };
  sessionUser.privileged = true;
};
beforeEach(() => as("STAFF"));

/** A mentorship of four sessions of ₹3,000.00 whose fourth its member paid for, at a surcharge that brings it to about ₹5,000.00. */
async function plan(of: Side, cap = 3): Promise<Charge> {
  const c = await withCharge(
    await scheduled("INVOICE", {
      cap,
      terms: {
        overageBehavior: "CHARGE_MEMBER",
        overageSurchargeBps: of === "under" ? 5_649 : 5_651,
      },
    }),
  );
  await pay(c);
  return c;
}

/** A booking of which the sponsor paid ₹1,000.00 a session, and its member the rest with a 10% surcharge. */
async function booked(body: CheckoutBody, paid = true) {
  const member = await poolMember({
    overageBehavior: "CHARGE_MEMBER",
    creditBudgetPaise: 5_000_000,
    priceCapPerEngagementPaise: 100_000,
  });
  await addressedOrg(member);
  await book(member, body);
  const { id, parentPayment } = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: { not: null } },
    select: {
      id: true,
      parentPayment: { select: { id: true, appointmentId: true } },
    },
  });
  if (paid) await pay({ sideId: id });
  return {
    ...member,
    sideId: id,
    parentId: parentPayment!.id,
    appointmentId: parentPayment!.appointmentId!,
  };
}
async function consultation(pricePaise: number) {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Limit consultation");
  await prisma.consultationPlan.update({ where: { id }, data: { pricePaise } });
  return consultationCheckout(id, futureAt(6, 10), `q-${randomUUID()}`);
}

type Paid = Pick<Charge, "parentId" | "sideId" | "userId" | "orgId">;
/** What the member's payment gave back, and what every door counts of the sponsor's. */
const back = async ({ parentId, sideId }: Paid) => {
  await sweepOwed(parentId);
  await sweepOwed(sideId);
  return (await side({ sideId })).back;
};
const sent = ({ parentId }: Paid) =>
  prisma.refund.count({ where: { paymentId: parentId } });

/** Staff recommend a refund on the booking's case; `approve` is the approval by whoever is signed in. */
async function recommended(
  c: Paid,
  remedy: { amountPaise: number; sessions?: number },
  /** Runs once the approval is claimed, before its refund is sent. */
  onClaimed?: () => Promise<void>,
) {
  const { id: caseId } = await seedCase(c.userId, {
    category: "PAYMENT_ISSUE",
    organizationId: c.orgId,
    subjects: [
      { subjectType: "PAYMENT", subjectId: c.parentId, isPrimary: true },
    ],
  });
  const recommendation = await performCaseAction(caseId, operator, {
    action: "RECOMMEND_REFUND",
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(caseId),
    paymentId: c.parentId,
    reason: "The expert missed a session",
    releasesSeat: false,
    ...remedy,
  });
  const recommendationId = rowId(recommendation);
  const row = await prisma.supportFinancialRecommendation.findUniqueOrThrow({
    where: { id: recommendationId },
  });
  const quote = () =>
    prisma.$transaction((tx) => quoteCaseRefund(tx, caseId, row));
  return {
    quote,
    reserved: () =>
      prisma.$transaction((tx) =>
        assertCaseRefundReviewable(tx, caseId, operator, {
          recommendationId,
          approve: true,
        }),
      ),
    /** Approves what the page shows now, or showed as `preview`. */
    approve: async (preview?: Awaited<ReturnType<typeof quote>>) => {
      const { refundablePaise, memberCharges } = preview ?? (await quote());
      return performCaseAction(
        caseId,
        operator,
        {
          action: "REVIEW_REFUND",
          clientActionId: randomUUID(),
          expectedUpdatedAt: await caseVersion(caseId),
          recommendationId,
          approve: true,
          reason: "Checked with both sides",
          expectedRefundablePaise: refundablePaise,
          expectedMemberPaise: memberCharges.reduce(
            (sum, charge) => sum + charge.newPaise,
            0,
          ),
        },
        onClaimed,
      );
    },
  };
}

/** The price of one session whose member pays about ₹5,000.00 of it. */
const PRICE = { under: 463_700, over: 463_800 };

/** Each door on a booking whose member gets just under or just over ₹5,000.00 back. */
const DOORS: Record<
  string,
  (of: Side) => Promise<{
    c: Paid;
    /** What the door counts against the 24-hour limit, once it passed. */
    act: () => Promise<number>;
  }>
> = {
  "support takes a session off a running plan": async (of) => {
    const c = await plan(of);
    await held(planOf(c), 2);
    await drop(planOf(c));
    const { reserved, approve } = await recommended(c, {
      amountPaise: 54_000,
      sessions: 1,
    });
    return {
      c,
      act: async () => {
        const { paise, memberPaise } = await reserved();
        await approve();
        return paise + memberPaise;
      },
    };
  },
  "support refunds half of a consultation": async (of) => {
    const c = await booked(
      await consultation(of === "under" ? 842_500 : 842_800),
    );
    const { amountPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: c.parentId },
      select: { amountPaise: true },
    });
    const { reserved, approve } = await recommended(c, {
      amountPaise: amountPaise / 2,
    });
    return {
      c,
      act: async () => {
        const { paise, memberPaise } = await reserved();
        await approve();
        return paise + memberPaise;
      },
    };
  },
  "our team cancels a running plan": async (of) => {
    const c = await plan(of);
    await held(planOf(c), 3);
    return { c, act: () => platformCancel(c.appointmentId) };
  },
  "our team cancels a consultation": async (of) => {
    const c = await booked(await consultation(PRICE[of]));
    return { c, act: () => platformCancel(c.appointmentId) };
  },
  "staff rule a consultation's expert absent": async (of) => {
    const c = await booked(await consultation(PRICE[of]));
    const endsAt = new Date(Date.now() - HOUR_MS);
    const { id } = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: c.appointmentId },
      select: { id: true },
    });
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        startsAt: new Date(endsAt.getTime() - HOUR_MS),
        endsAt,
        completionStatus: "UNVERIFIED",
        outcome: "INCONCLUSIVE",
        outcomeAt: new Date(),
      },
    });
    return { c, act: () => rulesAbsent(id) };
  },
  "staff remove a webinar attendee": async (of) => {
    const { webinarId, body } = await webinar(PRICE[of]);
    const c = await booked(body);
    return {
      c,
      act: async () => {
        const seat = {
          kind: "webinar" as const,
          eventId: webinarId,
          userId: c.userId,
        };
        await removeWithinStaffLimit(
          { userId: operator.userId, role: operator.role },
          { webinarId },
          async (authorizeRefund) =>
            leaveEventSeat({
              ...seat,
              actorUserId: operator.userId,
              isSelfLeave: false,
              expected: await shownSeatTerms(seat),
              authorizeRefund,
            }),
        );
        return rollingRefundPaise(prisma, operator.userId, new Date());
      },
    };
  },
};
async function webinar(price: number) {
  const seeded = await seedWebinar({ capacity: 20, price });
  return {
    webinarId: seeded.webinarId,
    body: seatCheckoutInput(seeded, `q-${randomUUID()}`) as CheckoutBody,
  };
}
async function platformCancel(appointmentId: string): Promise<number> {
  const quote = await previewedCancel(appointmentId);
  if (quote.paid === false) throw new Error("not paid");
  let reserved = 0;
  const { release } = await runPlatformCancel(
    appointmentId,
    {
      reason: "OTHER",
      expectedRefundPaise: quote.estimatedRefundPaise,
      ...shownQuoteBody(quote),
    },
    {
      actor: operator,
      opsActionId: randomUUID(),
      recordIntent: async (after) => {
        reserved = Number(after.reservedPaise);
      },
    },
  );
  await release();
  return reserved;
}
async function rulesAbsent(occurrenceId: string): Promise<number> {
  let reserved = 0;
  const { release } = await decideWithinStaffLimit(
    {
      actor: operator,
      recordIntent: async (after) => {
        reserved = Number(after.reservedPaise);
      },
    },
    { occurrenceId, decision: "HOST_ABSENT" },
    (assertInTx) =>
      overturnSessionOutcome({
        occurrenceId,
        outcome: "HOST_ABSENT",
        actorUserId: operator.userId,
        assertInTx,
      }),
  );
  await release?.();
  return reserved;
}

describe.each(Object.entries(DOORS))("%s", (_, open) => {
  it("sends the member just under ₹5,000.00, and counts it with the sponsor's part", async () => {
    const { c, act } = await open("under");
    const counted = await act();
    const member = await back(c);
    expect(member).toBeGreaterThan(LIMIT - 200);
    expect(member).toBeLessThanOrEqual(LIMIT);
    const { _sum } = await prisma.refund.aggregate({
      where: { paymentId: c.parentId, status: "SUCCEEDED" },
      _sum: { amountPaise: true },
    });
    expect(counted).toBe(Number(_sum.amountPaise) + member);
  });

  it("asks for an admin just over it, sends nothing, and the admin sends it", async () => {
    const { c, act } = await open("over");
    await expect(act()).rejects.toMatchObject({ code: "ADMIN_REQUIRED" });
    expect(await sent(c)).toBe(0);
    expect(await back(c)).toBe(0);
    await as("ADMIN");
    await act();
    expect(await back(c)).toBeGreaterThan(LIMIT);
  });
});

it("one class session cancelled for its host is judged on each member's quarter of their own payment", async () => {
  for (const [price, refused] of [
    [1_854_800, false],
    [1_855_200, true],
  ] as const) {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { verificationStatus: "VERIFIED" },
    });
    const cls = await seedClassUnderWay(host, {
      price,
      sessions: 4,
      delivered: 0,
    });
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    await booked(
      (await classCheckoutInput(
        { ...cls, classPlanId },
        `q-${randomUUID()}`,
      )) as CheckoutBody,
    );
    const preview = await previewSessionDecision(operator, {
      occurrenceId: cls.occurrenceIds[3],
      decision: "CANCEL_SESSION",
    });
    expect(preview.refusal !== null).toBe(refused);
    // The sponsor's ₹1,000.00 of the session, and about ₹5,000.00 of the member's.
    expect(Math.abs(preview.refundPaise - 100_000 - LIMIT)).toBeLessThan(200);
  }
});

it("two extra sessions of a running plan ruled missed one after the other: the second takes the member's payment past ₹5,000.00", async () => {
  const c = await plan("under", 2);
  await held(planOf(c), 4);
  const [last, third] = await standing(planOf(c));
  // It goes back at the plan's end, so it is only owed so far.
  await rulesAbsent(last.id);
  expect((await side(c)).back).toBe(0);
  await expect(rulesAbsent(third.id)).rejects.toMatchObject({
    code: "ADMIN_REQUIRED",
  });
  await as("ADMIN");
  await rulesAbsent(third.id);
});

it("what the case page shows names the member's part, on what their payment gave back before", async () => {
  const c = await plan("under");
  await held(planOf(c), 2);
  await drop(planOf(c));
  const { quote } = await recommended(c, { amountPaise: 54_000, sessions: 1 });
  const { memberCharges } = await quote();
  expect(memberCharges).toEqual([
    { paymentId: c.sideId, newPaise: expect.any(Number), priorPaise: 0 },
  ]);
});

describe("the member pays after the reviewer opened the refund", () => {
  const half = async (onClaimed?: (c: Paid) => Promise<unknown>) => {
    const c = await booked(await consultation(300_000), false);
    const { amountPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: c.parentId },
      select: { amountPaise: true },
    });
    const review = await recommended(
      c,
      { amountPaise: amountPaise / 2 },
      async () => void (await onClaimed?.(c)),
    );
    return { c, ...review };
  };

  it("before the approval: it is refused until they see what goes back to the member", async () => {
    const { c, quote, approve } = await half();
    const opened = await quote();
    expect(opened.memberCharges).toEqual([]);
    await pay(c);
    await expect(approve(opened)).rejects.toMatchObject({
      code: "PREVIEW_CHANGED",
    });
    expect(await sent(c)).toBe(0);
    const [{ newPaise }] = (await quote()).memberCharges;
    await approve();
    expect(await back(c)).toBe(newPaise);
  });

  it("between the approval and its refund: nothing is sent, and approving again shows it", async () => {
    const { c, quote, approve } = await half(async (charge) => {
      if ((await side(charge)).status !== "SUCCEEDED") await pay(charge);
    });
    await expect(approve()).rejects.toMatchObject({ code: "PREVIEW_CHANGED" });
    expect(await sent(c)).toBe(0);
    const [{ newPaise }] = (await quote()).memberCharges;
    await approve();
    expect(await back(c)).toBe(newPaise);
  });
});
