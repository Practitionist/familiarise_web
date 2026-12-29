/** Class pay per session on the database tier: a paid seat with its earnings written by the real accrual, the ruling that a session was held, and what the seat's rows say. */
import { beforeEach, vi } from "vitest";
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts/earnings-service";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { seedUser } from "../seed";
import { HOUR_MS, seedHost } from "./harness";
import {
  acceptedCoInstructor,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { sessionHeldDaysAgo } from "./harness-release-doors";

export const DAY_MS = 24 * HOUR_MS;
/** Four ₹200.03 sessions, so every share rounds. */
export const SHAPE = { price: 80_012, sessions: 4, delivered: 0 };
/** Seven days, and three more for the seeded expert, who is new. */
export const EXPERT_HOLD_MS = 10 * DAY_MS;
export const ORG_HOLD_MS = 7 * DAY_MS;

/** Every refund runs for real, with its cascade, over the mocked gateway. */
export function realRefundsEachTest(): void {
  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import("../../../lib/payments/operations/booking-refund")
    >("../../../lib/payments/operations/booking-refund");
    refundDoor.refundBookingPayment.mockReset();
    refundDoor.refundBookingPayment.mockImplementation(
      actual.refundBookingPayment,
    );
  });
}

/** A four-session class on an organisation's plan (platform 10%, organisation 30%) with one captured seat and no earnings yet. */
export async function classWithSeat({
  coInstructor = false,
  price = SHAPE.price,
} = {}) {
  const shape = { ...SHAPE, price };
  const host = await seedHost();
  const { orgId } = await seedOrgWithExpert(host);
  await prisma.rateCard.create({
    data: {
      ownerOrgId: orgId,
      platformBps: 1_000,
      orgBps: 3_000,
      expertBps: 6_000,
      effectiveFrom: new Date(Date.now() - 365 * DAY_MS),
    },
  });
  const cls = await seedClassUnderWay(host, shape);
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { organizationId: orgId },
  });
  if (coInstructor) await acceptedCoInstructor(cls.classId);
  const seat = await seatClassBuyer(cls, shape);
  await prisma.payment.update({
    where: { id: seat.paymentId },
    data: { isMockPayment: false, capturedAt: new Date() },
  });
  return { host, orgId, cls, seat };
}
/** The expert's own four-session class, no organisation, with one captured seat that paid `price`; the expert earns 80% of it. */
export async function soloClassWithSeat(
  host: Awaited<ReturnType<typeof seedHost>>,
  price = 600_000,
) {
  const shape = { price, sessions: 4, delivered: 0 };
  const cls = await seedClassUnderWay(host, shape);
  const seat = await seatClassBuyer(cls, shape);
  await prisma.payment.update({
    where: { id: seat.paymentId },
    data: { isMockPayment: false, capturedAt: new Date() },
  });
  await accrue(seat.paymentId);
  return { host, cls, seat };
}
export type ClassWithSeat = Awaited<ReturnType<typeof classWithSeat>>;

/** The capture's earnings write, in its transaction; `late` writes them on their own afterwards. */
export async function accrue(paymentId: string, late = false) {
  const write = async (tx?: Tx) => {
    const resolved = await resolvePaymentForEarnings(
      { id: paymentId },
      "CLASS",
      tx,
    );
    await createEarningsFromPayment({
      payment: resolved!.paymentForEarnings,
      appointmentType: resolved!.earningsAppointmentType,
      teamAt: new Date(),
      tx,
    });
  };
  if (late) await write();
  else {
    await prisma.$transaction((tx) => write(tx), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 20_000,
    });
  }
}

/** Leaves a past session waiting for a person; answers when it ended. */
export async function parks(cls: ClassWithSeat["cls"], number: number) {
  const occurrenceId = cls.occurrenceIds[number - 1];
  // Session 1 is the oldest.
  await sessionHeldDaysAgo(occurrenceId, 60 - number);
  const { endsAt } = await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
    select: { endsAt: true },
  });
  return endsAt;
}

/** Staff rule that a parked session was held; answers when it ended. */
export async function rulesHeld(cls: ClassWithSeat["cls"], number: number) {
  const endsAt = await parks(cls, number);
  await ruled(cls, number, "HELD");
  return endsAt;
}

export const ruled = async (
  cls: ClassWithSeat["cls"],
  number: number,
  outcome: "HELD" | "CUT_SHORT" | "PLATFORM_OUTAGE",
) =>
  overturnSessionOutcome({
    occurrenceId: cls.occurrenceIds[number - 1],
    outcome,
    actorUserId: (await seedUser("ADMIN")).userId,
  });

/** The seat's expert rows, by payee and then session count. */
export const expertRows = (paymentId: string) =>
  prisma.expertEarnings.findMany({
    where: { paymentId },
    orderBy: [{ role: "asc" }, { cycleOrdinal: "asc" }],
  });

export const orgRow = (paymentId: string) =>
  prisma.organizationEarnings.findFirstOrThrow({
    where: { paymentId, role: "OWNER" },
  });

type Rows = Awaited<ReturnType<typeof expertRows>>;

/** The dates of the rows, as milliseconds. */
export const datesOf = (rows: Rows) =>
  rows.map((r) => r.holdUntilAt?.getTime() ?? null);

/** Every paisa of the sale: what the experts, the organisation and the platform hold of it. */
export async function sharesOf(paymentId: string) {
  const rows = await expertRows(paymentId);
  const org = await prisma.organizationEarnings.aggregate({
    where: { paymentId },
    _sum: { orgSharePaise: true, platformFeePaise: true },
  });
  const sum = (
    key: "grossAmountPaise" | "platformFeePaise" | "expertSharePaise",
  ) => rows.reduce((total, r) => total + Number(r[key]), 0);
  return {
    gross: sum("grossAmountPaise"),
    expertFee: sum("platformFeePaise"),
    expert: sum("expertSharePaise"),
    org: Number(org._sum.orgSharePaise),
    platform: Number(org._sum.platformFeePaise),
  };
}
