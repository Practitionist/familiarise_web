/**
 * The minimum-group job on real Postgres: a class whose host never answered is cancelled through the real cancel route,
 * every paid seat is refunded in full, no strike is recorded, and a second run does nothing.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).moneyDoorsOpenMock(),
);
import "./harness-cancel-route";
import prisma from "../../../lib/prisma";
import { expertReliabilityCorrelationId } from "../../../lib/booking/expert-reliability";
import { confirmMinSeats } from "../../../lib/booking/min-seats";
import { runMinSeats } from "../../../lib/booking/min-seats-job";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

/** Four lessons at the lowest price, the first two days out. */
const SHAPE = { price: 200_000, sessions: 4, delivered: 0 };

/** A class whose host wanted three seats, sold `seats` and was asked about its first session. */
async function askedClass(seats: number) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const first = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true },
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: {
      minSeatsAskedFor: first.startsAt,
      classPlan: { update: { minSeats: 3 } },
    },
  });
  const buyers = [];
  for (let i = 0; i < seats; i += 1)
    buyers.push(await seatClassBuyer(cls, SHAPE));
  return { host, cls, buyers };
}

const statusOf = async (classId: string) =>
  (
    await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      select: { status: true },
    })
  ).status;

it("cancels a class nobody answered for, refunds every seat once and strikes nobody", async () => {
  const { host, cls, buyers } = await askedClass(2);

  expect((await runMinSeats()).errors).toEqual([]);
  expect(await statusOf(cls.classId)).toBe("CANCELLED");
  for (const buyer of buyers)
    expect(await refundedPaise(buyer.paymentId)).toBe(SHAPE.price);
  expect(
    await prisma.systemEvent.count({
      where: {
        correlationId: expertReliabilityCorrelationId(host.expertProfileId),
      },
    }),
  ).toBe(0);

  expect((await runMinSeats()).errors).toEqual([]);
  for (const buyer of buyers)
    expect(await refundedPaise(buyer.paymentId)).toBe(SHAPE.price);
});

it("leaves a class alone once its host confirmed it or enough seats sold", async () => {
  const confirmed = await askedClass(1);
  await confirmMinSeats(
    prisma,
    { kind: "class", eventId: confirmed.cls.classId },
    new Date(),
  );
  const full = await askedClass(3);

  expect((await runMinSeats()).errors).toEqual([]);
  expect(await statusOf(confirmed.cls.classId)).toBe("SCHEDULED");
  expect(await statusOf(full.cls.classId)).toBe("SCHEDULED");
});
