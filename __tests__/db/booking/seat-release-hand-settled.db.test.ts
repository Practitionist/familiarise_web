/**
 * Money an operator settled by hand counts once against a released seat, by
 * the key its record names. An ₹8,000 class seat, eight ₹1,000 sessions, two
 * delivered: the admin whole-event refund owed it ₹6,000, its drive failed
 * once, and an operator paid the ₹6,000 by hand recorded as settling that
 * marker. The learner's own leave then quotes and commits ₹0 more, and so does
 * an organiser's removal: ₹6,000 in all. A hand refund recorded against an
 * unrelated obligation does not reduce the leave. Real participant DELETE,
 * real Postgres.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost, type SeededHost } from "./harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
  type ClassShape,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import { sessionUser } from "./harness-session";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-session").authAsSessionUser(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-session").rateLimitOff(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { DELETE as classDelete } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();

const EIGHT: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };

async function seatUnderWay() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, EIGHT);
  const buyer = await seatClassBuyer(cls, EIGHT);
  return { host, cls, buyer };
}

/** A refund the gateway refused, then the operator's hand refund recorded as settling `settledKey`. */
async function handSettled(
  paymentId: string,
  settledKey: string,
  paise: number,
  failedKey?: string,
) {
  if (failedKey) {
    await prisma.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(paise),
        status: "FAILED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: failedKey,
        paymentGateway: "RAZORPAY",
      },
    });
  }
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(paise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      dedupeKey: `ops:hand:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: { settledOwed: { key: settledKey, settledPaise: paise } },
    },
  });
}

async function send(
  actor: Record<string, unknown>,
  classId: string,
  userId: string,
  body?: unknown,
) {
  sessionUser.current = actor;
  const response = await classDelete(
    new Request(
      `http://localhost/api/participants/class/${classId}?userId=${userId}`,
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    ),
    { params: Promise.resolve({ classId }) },
  );
  return { status: response.status, body: (await response.json()) as unknown };
}

const asLearner = (userId: string) => ({
  id: userId,
  role: "CONSULTEE",
  consultantProfileId: null,
  consulteeProfileId: null,
  name: "Learner",
});
const asHost = (host: SeededHost) => ({
  id: host.userId,
  role: "CONSULTANT",
  consultantProfileId: host.consultantProfileId,
  consulteeProfileId: null,
  name: "Host",
});

const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId, userId, role: "CONSULTEE" },
      select: { status: true },
    })
  ).status;

describe("the admin event refund of ₹6,000, settled by hand after its drive failed", () => {
  const adminKey = (classId: string, paymentId: string) =>
    `admin-event-refund:${classId}:pay:${paymentId}`;

  it("the learner's leave quotes and commits ₹0 more: ₹6,000 in all", async () => {
    const { cls, buyer } = await seatUnderWay();
    const key = adminKey(cls.classId, buyer.paymentId);
    await handSettled(buyer.paymentId, key, 600_000, key);
    const seat = {
      kind: "class" as const,
      eventId: cls.classId,
      userId: buyer.userId,
    };
    const shown = await shownSeatTerms(seat);
    expect(shown).toEqual({
      expectedRefundPaise: 0,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
      expectedSupportDecides: false,
    });

    const left = await send(
      asLearner(buyer.userId),
      cls.classId,
      buyer.userId,
      shown,
    );

    expect(left.status).toBe(200);
    expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
    expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  });

  it("an organiser's removal sends ₹0 more: ₹6,000 in all", async () => {
    const { host, cls, buyer } = await seatUnderWay();
    const key = adminKey(cls.classId, buyer.paymentId);
    await handSettled(buyer.paymentId, key, 600_000, key);

    const removed = await send(asHost(host), cls.classId, buyer.userId);

    expect(removed.status).toBe(200);
    expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
    expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  });
});

it("a hand refund that settled an unrelated obligation does not reduce the leave: ₹6,000, ₹7,000 in all", async () => {
  const { cls, buyer } = await seatUnderWay();
  await handSettled(
    buyer.paymentId,
    `case-recommendation:${randomUUID()}:pay:${buyer.paymentId}`,
    100_000,
  );
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(600_000);

  expect(
    (await send(asLearner(buyer.userId), cls.classId, buyer.userId, shown))
      .status,
  ).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});
