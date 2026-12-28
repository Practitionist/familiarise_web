/**
 * The organisation record on real Postgres: a stale or unsafe change writes nothing,
 * and delete blocks, soft-deletes or removes according to what the row still owes.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import { DELETE, PATCH } from "../../../app/api/organizations/[orgId]/route";
import { GET as SETTINGS } from "../../../app/api/organizations/[orgId]/settings/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import {
  addMember,
  auditActions,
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

const route = (orgId: string) => ({ params: Promise.resolve({ orgId }) });

const patch = (org: SponsorOrg, body: object) =>
  PATCH(jsonRequest("PATCH", body), route(org.orgId));

const remove = (orgId: string) => DELETE(jsonRequest("DELETE"), route(orgId));

const orgRow = async (id: string) =>
  toPlain(
    await prisma.organization.findUnique({
      where: { id },
      include: { taxInfo: true },
    }),
  );

describe("PATCH an organisation", () => {
  it("takes a website only as an http or https link", async () => {
    const org = await seedSponsorOrg();

    const res = await patch(org, { website: "ftp://acme.test" });

    expect(res.status).toBe(400);
  });

  it("shows the saved public profile in settings, so saving the form keeps it", async () => {
    const org = await seedSponsorOrg();
    const profile = {
      description: "Practice interviews with people who hire.",
      industry: "Education",
      website: "https://acme.test",
      directoryType: "CONSULTING_AGENCY",
    };

    expect((await patch(org, profile)).status).toBe(200);
    const res = await SETTINGS(jsonRequest("GET"), route(org.orgId));

    expect(res.status).toBe(200);
    expect((await res.json()).profile).toMatchObject(profile);
  });

  it("refuses a type of place it does not know", async () => {
    const org = await seedSponsorOrg();

    const res = await patch(org, { directoryType: "CLUB" });

    expect(res.status).toBe(400);
  });

  it("switches hosting off once only refunded earnings are left", async () => {
    const org = await seedSponsorOrg();
    await prisma.organization.update({
      where: { id: org.orgId },
      data: { canHost: true },
    });
    const seedEarning = async (status: "REFUNDED" | "READY") => {
      const payment = await prisma.payment.create({
        data: {
          amountPaise: BigInt(100_000),
          originalAmountPaise: BigInt(100_000),
          paymentMethod: "CARD",
          paymentIntent: `order_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: "SUCCEEDED",
          userId: org.owner.userId,
          hostOrganizationId: org.orgId,
          isMockPayment: true,
          legs: { create: [{ source: "CARD", amountPaise: BigInt(100_000) }] },
        },
        select: { id: true },
      });
      return prisma.organizationEarnings.create({
        data: {
          organizationId: org.orgId,
          paymentId: payment.id,
          grossAmountPaise: BigInt(100_000),
          platformFeePaise: BigInt(10_000),
          orgSharePaise: BigInt(90_000),
          expertSharePaise: BigInt(0),
          status,
        },
        select: { id: true },
      });
    };
    await seedEarning("REFUNDED");
    const owed = await seedEarning("READY");

    const expectedVersion = (await orgRow(org.orgId))?.version;
    const blocked = await patch(org, { canHost: false, expectedVersion });
    expect(await blocked.json()).toMatchObject({
      code: "CANHOST_WINDDOWN_REQUIRED",
      counts: { unsettledEarnings: 1 },
    });

    await prisma.organizationEarnings.update({
      where: { id: owed.id },
      data: { status: "REFUNDED" },
    });
    const res = await patch(org, { canHost: false, expectedVersion });
    expect(res.status).toBe(200);
    expect(await orgRow(org.orgId)).toMatchObject({ canHost: false });
  });

  it("stores the GSTIN with its state code and names the change in the audit log", async () => {
    const org = await seedSponsorOrg();

    const res = await patch(org, {
      gstin: "29AAAAA0000A1Z5",
      gstStateCode: "07",
      paymentTermsDays: 45,
    });

    expect(res.status).toBe(200);
    expect(await orgRow(org.orgId)).toMatchObject({
      paymentTermsDays: 45,
      taxInfo: { gstin: "29AAAAA0000A1Z5", gstStateCode: "29" },
    });
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.SETTINGS.SETTINGS_CHANGED,
    ]);
  });

  it("writes nothing for a stale version, a live-seat wind-down or a role outside the field", async () => {
    const org = await seedSponsorOrg();
    const { programId } = await seedSeatProgram(org, { seats: 1 });
    const learner = await addMember(org.orgId, "MEMBER");
    await seedSeat(programId, learner.membershipId);
    const before = await orgRow(org.orgId);
    const version = before?.version ?? 0;

    const stale = await patch(org, {
      canHost: false,
      expectedVersion: version + 1,
    });
    expect(await stale.json()).toMatchObject({ code: "VERSION_CONFLICT" });

    await prisma.organization.update({
      where: { id: org.orgId },
      data: { canHost: true },
    });
    const flip = await patch(org, {
      canSponsor: false,
      expectedVersion: version,
    });
    expect(await flip.json()).toMatchObject({
      code: "CANSPONSOR_WINDDOWN_REQUIRED",
      counts: { liveAssignments: 1 },
    });

    const billing = await addMember(org.orgId, "BILLING_ADMIN");
    signIn(billing.userId);
    expect((await patch(org, { name: "Renamed" })).status).toBe(403);

    expect(await orgRow(org.orgId)).toMatchObject({
      name: before?.name,
      canSponsor: true,
      version,
    });
    expect(await auditActions(org.orgId)).toEqual([]);
  });
});

describe("DELETE an organisation", () => {
  it("refuses while a contract is live and changes nothing", async () => {
    const org = await seedSponsorOrg();
    await seedSeatProgram(org);
    const before = await orgRow(org.orgId);

    const res = await remove(org.orgId);

    expect(res.status).toBe(409);
    expect(await orgRow(org.orgId)).toEqual(before);
  });

  it("deactivates an organisation with a billing account once and scrubs its contacts", async () => {
    const org = await seedSponsorOrg();
    await prisma.organization.update({
      where: { id: org.orgId },
      data: {
        billingEmail: "billing@db-tier.example.invalid",
        supportContactEmail: "support@db-tier.example.invalid",
      },
    });

    const answers = await Promise.all([remove(org.orgId), remove(org.orgId)]);

    const statuses = answers.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    // The loser is refused by the status CAS, or by the gate if it ran after.
    expect([403, 404, 409]).toContain(statuses[1]);
    const row = await orgRow(org.orgId);
    expect(row).toMatchObject({
      status: "DEACTIVATED",
      billingEmail: null,
      supportContactEmail: null,
    });
    expect(row?.deletedAt).not.toBeNull();
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.SETTINGS.ORG_SOFT_DELETED,
    ]);
  });

  it("removes an empty shell with its setup rows and recent audit rows", async () => {
    const org = await prisma.organization.create({
      data: {
        name: "Database tier shell",
        slug: `db-tier-shell-${randomUUID()}`,
        status: "ACTIVE",
        canSponsor: true,
      },
      select: { id: true },
    });
    const owner = await addMember(org.id, "OWNER");
    await prisma.orgAuditLog.create({
      data: {
        organizationId: org.id,
        actorOrgMembershipId: owner.membershipId,
        category: "SETTINGS",
        action: AUDIT_ACTIONS.SETTINGS.SETTINGS_CHANGED,
        description: "Onboarding",
      },
    });
    await prisma.organizationPayoutAccount.create({
      data: {
        organizationId: org.id,
        accountHolderName: "Database Tier",
        accountNumberLast4: "4321",
        bankName: "HDFC",
      },
    });
    signIn(owner.userId);

    const res = await remove(org.id);

    expect(res.status).toBe(204);
    expect(await orgRow(org.id)).toBeNull();
    expect(
      await prisma.orgMembership.count({ where: { organizationId: org.id } }),
    ).toBe(0);
    expect(await auditActions(org.id)).toEqual([]);
  });
});
