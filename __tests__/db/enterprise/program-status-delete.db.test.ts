/**
 * Cancelling, editing and deleting a program on real Postgres: seats are freed once,
 * a program in use keeps its money terms, and only an unused one is deleted.
 */
import { describe, expect, it, vi } from "vitest";

import {
  DELETE,
  PATCH,
} from "../../../app/api/organizations/[orgId]/programs/[programId]/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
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

const route = (org: SponsorOrg, programId: string) => ({
  params: Promise.resolve({ orgId: org.orgId, programId }),
});

const patch = (org: SponsorOrg, programId: string, body: object) =>
  PATCH(jsonRequest("PATCH", body), route(org, programId));

const programRow = async (id: string) =>
  toPlain(
    await prisma.program.findUnique({
      where: { id },
      include: {
        licensedSeatConfig: true,
        assignments: { select: { status: true }, orderBy: { status: "asc" } },
      },
    }),
  );

async function seedProgramWithSeat() {
  const org = await seedSponsorOrg();
  const program = await seedSeatProgram(org, { seats: 1 });
  const learner = await addMember(org.orgId, "MEMBER");
  await seedSeat(program.programId, learner.membershipId);
  return { org, ...program };
}

describe("PATCH a program", () => {
  it("cancels once: every seat closes and only the billed ones are freed", async () => {
    const org = await seedSponsorOrg();
    // Three billed: two live seats here and one held by another program.
    const { programId, subscriptionId } = await seedSeatProgram(org, {
      seats: 3,
    });
    for (let i = 0; i < 3; i++) {
      const learner = await addMember(org.orgId, "MEMBER");
      const seatId = await seedSeat(programId, learner.membershipId);
      if (i === 2) {
        await prisma.programAssignment.update({
          where: { id: seatId },
          data: { status: "PAUSED" },
        });
      }
    }
    const cancel = () => patch(org, programId, { status: "CANCELLED" });

    const answers = await Promise.all([cancel(), cancel()]);

    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const row = await programRow(programId);
    expect(row?.status).toBe("CANCELLED");
    expect(row?.assignments.map((a) => a.status)).toEqual([
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
    ]);
    expect(await billedSeats(subscriptionId)).toBe(1);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_CANCELLED,
    ]);

    expect((await patch(org, programId, { status: "ACTIVE" })).status).toBe(
      409,
    );
    expect((await programRow(programId))?.status).toBe("CANCELLED");
  });

  it("writes the new rate on an unused program and refuses it on one in use", async () => {
    const used = await seedProgramWithSeat();
    const before = await programRow(used.programId);

    const refused = await patch(used.org, used.programId, {
      name: "Renamed with a new rate",
      ratePerSeatPaise: 90_000,
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "PROGRAM_CONFIG_LOCKED",
    });
    expect(await programRow(used.programId)).toEqual(before);

    const org = await seedSponsorOrg();
    const unused = await seedSeatProgram(org);
    expect(
      (await patch(org, unused.programId, { ratePerSeatPaise: 90_000 })).status,
    ).toBe(200);
    expect(
      (await programRow(unused.programId))?.licensedSeatConfig
        ?.ratePerSeatPaise,
    ).toBe(90_000);
  });
});

describe("DELETE a program", () => {
  it("refuses one with a seat and removes an unused one with its config", async () => {
    const used = await seedProgramWithSeat();
    const refused = await DELETE(
      jsonRequest("DELETE"),
      route(used.org, used.programId),
    );
    expect(refused.status).toBe(409);
    expect((await programRow(used.programId))?.assignments).toHaveLength(1);
    expect(await billedSeats(used.subscriptionId)).toBe(1);

    const org = await seedSponsorOrg();
    const unused = await seedSeatProgram(org);
    const res = await DELETE(
      jsonRequest("DELETE"),
      route(org, unused.programId),
    );
    expect(res.status).toBe(204);
    expect(await programRow(unused.programId)).toBeNull();
    expect(
      await prisma.licensedSeatConfig.count({
        where: { programId: unused.programId },
      }),
    ).toBe(0);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PROGRAM.PROGRAM_DELETED,
    ]);
  });
});
