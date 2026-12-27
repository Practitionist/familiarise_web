/**
 * Ending or editing one seat on real Postgres: the billed seat is freed once,
 * a used seat keeps its usage row, and only governance moves its period.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import {
  DELETE,
  PATCH,
} from "../../../app/api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import {
  addMember,
  auditActions,
  billedSeats,
  daysFromNow,
  jsonRequest,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);

async function seedTwoSeats(dates?: { periodStart: Date; periodEnd: Date }) {
  const org = await seedSponsorOrg();
  const program = await seedSeatProgram(org, { seats: 2 });
  const first = await addMember(org.orgId, "MEMBER");
  const second = await addMember(org.orgId, "MEMBER");
  const seatId = await seedSeat(program.programId, first.membershipId, dates);
  await seedSeat(program.programId, second.membershipId, dates);
  return { org, ...program, seatId, learner: first };
}

/** A seat still to start, the only kind a per-person licence lets go. */
const seedUnstartedSeats = () =>
  seedTwoSeats({ periodStart: daysFromNow(5), periodEnd: daysFromNow(35) });

const route = (org: SponsorOrg, programId: string, assignmentId: string) => ({
  params: Promise.resolve({ orgId: org.orgId, programId, assignmentId }),
});

const seatRow = async (id: string) =>
  toPlain(await prisma.programAssignment.findUniqueOrThrow({ where: { id } }));

describe("PATCH one seat", () => {
  it("cancels it once: the period ends now and one billed seat is freed", async () => {
    const { org, programId, seatId, subscriptionId } = await seedTwoSeats();
    const before = Date.now();
    const cancel = () =>
      PATCH(
        jsonRequest("PATCH", { cancel: true }),
        route(org, programId, seatId),
      );

    const answers = await Promise.all([cancel(), cancel()]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const row = await seatRow(seatId);
    expect(row.status).toBe("CANCELLED");
    expect(row.periodEnd.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.periodEnd.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await billedSeats(subscriptionId)).toBe(1);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_UNASSIGNED,
    ]);
  });

  it("lets an Owner move the period, never a Manager, and never on a cancelled seat", async () => {
    const { org, programId, seatId } = await seedTwoSeats();
    const periodEnd = daysFromNow(60);
    const extend = (body: object) =>
      PATCH(jsonRequest("PATCH", body), route(org, programId, seatId));
    const original = await seatRow(seatId);
    const manager = await addMember(org.orgId, "MANAGER");

    signIn(manager.userId);
    expect((await extend({ periodEnd })).status).toBe(403);
    expect((await seatRow(seatId)).periodEnd).toEqual(original.periodEnd);

    signIn(org.owner.userId);
    expect((await extend({ periodEnd })).status).toBe(200);
    expect((await seatRow(seatId)).periodEnd).toEqual(periodEnd);

    expect((await extend({ cancel: true })).status).toBe(200);
    const cancelled = await seatRow(seatId);
    expect((await extend({ periodEnd: daysFromNow(90) })).status).toBe(409);
    expect(await seatRow(seatId)).toEqual(cancelled);
  });

  it("refuses a period that runs into the member's next seat, changing nothing", async () => {
    const { org, programId, seatId, learner } = await seedTwoSeats();
    await seedSeat(programId, learner.membershipId, {
      periodStart: daysFromNow(30),
      periodEnd: daysFromNow(60),
    });
    const before = await seatRow(seatId);

    const res = await PATCH(
      jsonRequest("PATCH", { periodEnd: daysFromNow(45) }),
      route(org, programId, seatId),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ASSIGNMENT_OVERLAP" });
    expect(await seatRow(seatId)).toEqual(before);
    expect(await auditActions(org.orgId)).toEqual([]);
  });
});

describe("DELETE one seat", () => {
  it("frees one billed seat when two deletes race", async () => {
    const { org, programId, seatId, subscriptionId } =
      await seedUnstartedSeats();
    const remove = () =>
      DELETE(jsonRequest("DELETE"), route(org, programId, seatId));

    const answers = await Promise.all([remove(), remove()]);

    expect(answers.map((r) => r.status).sort()).toEqual([204, 404]);
    expect(await billedSeats(subscriptionId)).toBe(1);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_UNASSIGNED,
    ]);
  });

  it("removes an unused seat and frees its billed seat once, even after a cancel", async () => {
    const { org, programId, seatId, subscriptionId } =
      await seedUnstartedSeats();
    const remove = () =>
      DELETE(jsonRequest("DELETE"), route(org, programId, seatId));

    await PATCH(
      jsonRequest("PATCH", { cancel: true }),
      route(org, programId, seatId),
    );
    expect((await remove()).status).toBe(204);

    expect(
      await prisma.programAssignment.findUnique({ where: { id: seatId } }),
    ).toBeNull();
    expect(await billedSeats(subscriptionId)).toBe(1);
    expect((await remove()).status).toBe(404);
    expect(await billedSeats(subscriptionId)).toBe(1);
  });

  it("refuses a seat with recorded usage and leaves seat and count alone", async () => {
    const { org, programId, seatId, subscriptionId, learner } =
      await seedTwoSeats();
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(0),
        paymentMethod: "NONE",
        paymentIntent: `license_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: learner.userId,
        organizationId: org.orgId,
      },
      select: { id: true },
    });
    await prisma.bookingUtilization.create({
      data: {
        programAssignmentId: seatId,
        paymentId: payment.id,
        priceAtBookingPaise: BigInt(0),
      },
    });
    const before = await seatRow(seatId);

    const res = await DELETE(
      jsonRequest("DELETE"),
      route(org, programId, seatId),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "PLACE_USED" });
    expect(await seatRow(seatId)).toEqual(before);
    expect(await billedSeats(subscriptionId)).toBe(2);
    expect(await auditActions(org.orgId)).toEqual([]);
  });
});
