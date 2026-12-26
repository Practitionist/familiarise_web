/**
 * A renewal may move a contract to another live purchase order; a contract's
 * page reads its invoices only for a billing reader, with what blocks ending
 * it; and the activity log narrows to one program.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { OrgRole } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { GET as readContract } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/route";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { GET as readAudit } from "../../../app/api/organizations/[orgId]/audit/route";
import {
  addMember,
  daysFromNow,
  jsonRequest,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
  type SponsorOrg,
} from "./harness-sponsor";

const access: { member: { id: string; role: OrgRole }; org: object } =
  vi.hoisted(() => ({ member: { id: "", role: "OWNER" }, org: {} }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async () => ({
    error: null,
    session: { user: { id: "owner", timezone: "Asia/Kolkata" } },
    ...access,
  })),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

let org: SponsorOrg;
let contractId: string;
let programId: string;

const order = (orgId: string, poNumber: string, validUntil: Date | null) =>
  prisma.purchaseOrder.create({
    data: {
      organizationId: orgId,
      poNumber,
      poDate: daysFromNow(-30),
      validUntil,
      totalAmountPaise: 1_000_000,
      remainingAmountPaise: 1_000_000,
    },
  });

beforeEach(async () => {
  org = await seedSponsorOrg();
  ({ contractId, programId } = await seedSeatProgram(org));
  access.member = { id: org.owner.membershipId, role: "OWNER" };
  access.org = {
    ...(await prisma.organization.findUniqueOrThrow({
      where: { id: org.orgId },
    })),
    requiresPO: true,
  };
});

const replace = (purchaseOrderId: string) =>
  supersede(
    new NextRequest("https://x.test/supersede", {
      method: "POST",
      body: JSON.stringify({ reason: "AMENDMENT", purchaseOrderId }),
    }),
    { params: Promise.resolve({ orgId: org.orgId, contractId }) },
  );

it("moves the new contract to another live purchase order", async () => {
  const next = await order(org.orgId, "PO-NEXT", null);

  const res = await replace(next.id);

  expect(res.status).toBe(201);
  const active = await prisma.contract.findFirstOrThrow({
    where: { organizationId: org.orgId, status: "ACTIVE" },
  });
  expect(active.purchaseOrderId).toBe(next.id);
});

it("refuses an expired order and another organisation's, changing nothing", async () => {
  const expired = await order(org.orgId, "PO-OLD", daysFromNow(-3));
  const elsewhere = await seedSponsorOrg();
  const foreign = await order(elsewhere.orgId, "PO-THEIRS", null);

  const late = await replace(expired.id);
  expect(late.status).toBe(409);
  expect(await late.json()).toMatchObject({ code: "PO_NOT_ACTIVE" });
  expect((await replace(foreign.id)).status).toBe(400);

  const rows = await prisma.contract.findMany({
    where: { organizationId: org.orgId },
  });
  expect(rows.map((c) => [c.id, c.status])).toEqual([[contractId, "ACTIVE"]]);
});

const read = async (role: OrgRole) => {
  access.member = { ...access.member, role };
  const res = await readContract(
    new NextRequest("https://x.test/contract"),
    { params: Promise.resolve({ orgId: org.orgId, contractId }) },
  );
  return res.json();
};

it("sends invoices to a billing reader only, drafts to a billing manager only", async () => {
  const account = await prisma.billingAccount.findUniqueOrThrow({
    where: { ownerOrgId: org.orgId },
  });
  const learner = await addMember(org.orgId, "MEMBER");
  await seedSeat(programId, learner.membershipId);
  for (const [invoiceNumber, status] of [
    ["INV-1", "ISSUED"],
    ["INV-2", "DRAFT"],
  ] as const) {
    await prisma.organizationInvoice.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: account.id,
        contractId,
        invoiceNumber,
        status,
        subtotalPaise: 10_000,
        totalPaise: 10_000,
        dueDate: daysFromNow(30),
      },
    });
  }

  const owner = await read("OWNER");
  expect(owner.invoiceCount).toBe(2);
  expect(owner.blockers).toEqual({ livePlaces: 1, unpaidInvoices: 1 });
  const maintainer = await read("MAINTAINER");
  expect(maintainer.invoices).toMatchObject([{ invoiceNumber: "INV-1" }]);
  // SUPPORT never reaches this route; the billing gate holds on its own.
  expect(await read("SUPPORT")).not.toHaveProperty("invoices");
});

it("narrows the activity log to one program, the replaced one included", async () => {
  const row = (details: object) =>
    prisma.orgAuditLog.create({
      data: {
        organizationId: org.orgId,
        category: "PROGRAM",
        action: AUDIT_ACTIONS.PROGRAM.PROGRAM_PAUSED,
        description: "row",
        details,
      },
    });
  const own = await row({ programId: "0190a000-0000-7000-8000-000000000001" });
  const replaced = await row({
    programId: "0190a000-0000-7000-8000-000000000002",
    successorProgramId: "0190a000-0000-7000-8000-000000000001",
  });
  await row({ programId: "0190a000-0000-7000-8000-000000000003" });

  const res = await readAudit(
    new NextRequest(
      "https://x.test/audit?programId=0190a000-0000-7000-8000-000000000001",
      jsonRequest("GET"),
    ),
    { params: Promise.resolve({ orgId: org.orgId }) },
  );

  const body = await res.json();
  expect(body.rows.map((r: { id: string }) => r.id).sort()).toEqual(
    [own.id, replaced.id].sort(),
  );
});
