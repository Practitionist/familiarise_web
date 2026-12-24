/**
 * Superseding a licensed-seat program on real Postgres: the successor takes the new
 * terms, live seats and usage, billed seats stay level, and it happens once.
 */
import { describe, expect, it, vi } from "vitest";

import { POST } from "../../../app/api/organizations/[orgId]/programs/[programId]/supersede/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import {
  addMember,
  auditActions,
  billedSeats,
  jsonRequest,
  seedSeat,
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

async function seedUsedProgram() {
  const org = await seedSponsorOrg();
  const program = await seedSeatProgram(org, { seats: 2 });
  const learners = [
    await addMember(org.orgId, "MEMBER"),
    await addMember(org.orgId, "MEMBER"),
  ];
  const usedSeatId = await seedSeat(
    program.programId,
    learners[0].membershipId,
    {
      engagementsUsed: 3,
      consumedPaise: 120_000,
    },
  );
  await seedSeat(program.programId, learners[1].membershipId);
  const host = await seedHost();
  await prisma.programExpertAllowlist.create({
    data: {
      programId: program.programId,
      expertProfileId: host.expertProfileId,
    },
  });
  return { org, ...program, learners, usedSeatId, host };
}

const supersede = (org: SponsorOrg, programId: string, body: object) =>
  POST(jsonRequest("POST", body), {
    params: Promise.resolve({ orgId: org.orgId, programId }),
  });

const programsOf = async (contractId: string) =>
  toPlain(
    await prisma.program.findMany({
      where: { contractId },
      include: {
        licensedSeatConfig: true,
        expertAllowlist: true,
        assignments: { orderBy: { orgMembershipId: "asc" } },
      },
      orderBy: { createdAt: "asc" },
    }),
  );

describe("POST supersede", () => {
  it("retires the old program and moves its seats, usage and allowlist to the new terms", async () => {
    const seeded = await seedUsedProgram();
    const { org, programId, contractId, usedSeatId, host } = seeded;

    const res = await supersede(org, programId, { ratePerSeatPaise: 70_000 });

    expect(res.status).toBe(201);
    const [old, next] = await programsOf(contractId);
    expect(old).toMatchObject({ id: programId, status: "CANCELLED" });
    expect(old.archivedAt).not.toBeNull();
    expect(old.assignments.map((a) => a.status)).toEqual([
      "CANCELLED",
      "CANCELLED",
    ]);
    expect(next).toMatchObject({
      status: "ACTIVE",
      licensedSeatConfig: {
        ratePerSeatPaise: 70_000,
        coveredEngagementsPerCycle: 4,
        activeSeatCount: 2,
      },
    });
    expect(next.configLockedAt).not.toBeNull();
    expect(next.expertAllowlist.map((e) => e.expertProfileId)).toEqual([
      host.expertProfileId,
    ]);
    const moved = next.assignments.find(
      (a) => a.orgMembershipId === seeded.learners[0].membershipId,
    );
    expect(moved).toMatchObject({
      status: "ACTIVE",
      engagementsUsed: 3,
      consumedPaise: 120_000,
    });
    const source = await prisma.programAssignment.findUniqueOrThrow({
      where: { id: usedSeatId },
    });
    expect(source.rolledToAssignmentId).toBe(moved?.id);
    expect(await billedSeats(seeded.subscriptionId)).toBe(2);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_SUPERSEDED,
    ]);
  });

  it("frees the billed seats when the seats are not migrated", async () => {
    const { org, programId, contractId, subscriptionId } =
      await seedUsedProgram();

    const res = await supersede(org, programId, { migrateAssignments: false });

    expect(res.status).toBe(201);
    const [, next] = await programsOf(contractId);
    expect(next.assignments).toEqual([]);
    expect(await billedSeats(subscriptionId)).toBe(0);
  });

  it("creates one successor when two requests race", async () => {
    const { org, programId, contractId, subscriptionId } =
      await seedUsedProgram();

    const answers = await Promise.all([
      supersede(org, programId, {}),
      supersede(org, programId, {}),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual([201, 409]);
    const programs = await programsOf(contractId);
    expect(programs.map((p) => p.status)).toEqual(["CANCELLED", "ACTIVE"]);
    expect(programs[1].assignments).toHaveLength(2);
    expect(await billedSeats(subscriptionId)).toBe(2);
  });

  it("writes nothing when the new overage terms are refused", async () => {
    const { org, programId, contractId, subscriptionId } =
      await seedUsedProgram();
    const before = await programsOf(contractId);

    // Charging past the cap needs a ceiling.
    const res = await supersede(org, programId, {
      overageBehavior: "CHARGE_ORG",
    });

    expect(res.status).toBe(400);
    expect(await programsOf(contractId)).toEqual(before);
    expect(await billedSeats(subscriptionId)).toBe(2);
    expect(await auditActions(org.orgId)).toEqual([]);
  });
});
