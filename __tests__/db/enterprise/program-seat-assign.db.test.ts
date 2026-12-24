/**
 * Assigning sponsored seats on real Postgres: one row and one billed seat per learner
 * and period, and none when any member is refused.
 */
import { describe, expect, it, vi } from "vitest";

import { POST } from "../../../app/api/organizations/[orgId]/programs/[programId]/assignments/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import prisma from "../../../lib/prisma";
import {
  addMember,
  auditActions,
  billedSeats,
  daysFromNow,
  jsonRequest,
  seedSeatProgram,
  seedSponsorOrg,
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

async function seedEmptyProgram() {
  const org = await seedSponsorOrg();
  const program = await seedSeatProgram(org);
  const learners = [
    await addMember(org.orgId, "MEMBER"),
    await addMember(org.orgId, "MEMBER"),
    await addMember(org.orgId, "MEMBER"),
  ];
  return { org, ...program, ids: learners.map((l) => l.membershipId) };
}

const period = { periodStart: daysFromNow(-1), periodEnd: daysFromNow(29) };

const assign = (org: SponsorOrg, programId: string, body: object) =>
  POST(jsonRequest("POST", { ...period, ...body }), {
    params: Promise.resolve({ orgId: org.orgId, programId }),
  });

const seatsOf = (programId: string) =>
  prisma.programAssignment.findMany({
    where: { programId },
    select: { orgMembershipId: true, status: true },
    orderBy: { orgMembershipId: "asc" },
  });

describe("POST a seat assignment", () => {
  it("bills one seat for one learner when the same request arrives twice", async () => {
    const { org, programId, subscriptionId, ids } = await seedEmptyProgram();
    const send = () => assign(org, programId, { orgMembershipId: ids[0] });

    const answers = await Promise.all([send(), send()]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect(await seatsOf(programId)).toEqual([
      { orgMembershipId: ids[0], status: "ACTIVE" },
    ]);
    expect(await billedSeats(subscriptionId)).toBe(1);
    const program = await prisma.program.findUniqueOrThrow({
      where: { id: programId },
    });
    expect(program.configLockedAt).not.toBeNull();
  });

  it("bills only the new learners of a bulk request", async () => {
    const { org, programId, subscriptionId, ids } = await seedEmptyProgram();
    await assign(org, programId, { orgMembershipId: ids[0] });

    const res = await assign(org, programId, { orgMembershipIds: ids });

    expect(res.status).toBe(201);
    expect((await seatsOf(programId)).map((s) => s.orgMembershipId)).toEqual(
      [...ids].sort(),
    );
    expect(await billedSeats(subscriptionId)).toBe(3);
  });

  it("writes nothing when one member of a bulk request may not hold a seat", async () => {
    const { org, programId, subscriptionId, ids } = await seedEmptyProgram();
    const manager = await addMember(org.orgId, "MANAGER");

    const res = await assign(org, programId, {
      orgMembershipIds: [ids[0], manager.membershipId],
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "SPONSOR_SEAT_ROLE",
      orgMembershipId: manager.membershipId,
    });
    expect(await seatsOf(programId)).toEqual([]);
    expect(await billedSeats(subscriptionId)).toBe(0);
    expect(await auditActions(org.orgId)).toEqual([]);
  });

  it("refuses an overlapping period and keeps the one seat", async () => {
    const { org, programId, subscriptionId, ids } = await seedEmptyProgram();
    await assign(org, programId, { orgMembershipId: ids[0] });

    const res = await assign(org, programId, {
      orgMembershipId: ids[0],
      periodStart: daysFromNow(10),
      periodEnd: daysFromNow(40),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ASSIGNMENT_OVERLAP" });
    expect(await seatsOf(programId)).toHaveLength(1);
    expect(await billedSeats(subscriptionId)).toBe(1);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_ASSIGNED,
    ]);
  });
});
