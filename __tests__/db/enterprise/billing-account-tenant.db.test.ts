/**
 * The tenant's billing-account door on real Postgres: it may lower credit and leave
 * INVOICE once nothing is owed, never raise credit or orphan money.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import { PATCH } from "../../../app/api/organizations/[orgId]/billing-account/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import {
  addMember,
  auditActions,
  daysFromNow,
  jsonRequest,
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

const patch = (org: SponsorOrg, body: object) =>
  PATCH(jsonRequest("PATCH", body), {
    params: Promise.resolve({ orgId: org.orgId }),
  });

const account = async (org: SponsorOrg) =>
  toPlain(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: org.billingAccountId },
    }),
  );

describe("PATCH the billing account", () => {
  it("lowers the credit limit in paise and refuses to raise it, remove it or take INVOICE funding", async () => {
    const org = await seedSponsorOrg();

    expect((await patch(org, { creditLimitPaise: 500_000 })).status).toBe(200);
    expect((await account(org)).creditLimitPaise).toBe(500_000);
    const lowered = await account(org);

    expect((await patch(org, { creditLimitPaise: 500_001 })).status).toBe(403);
    expect((await patch(org, { creditLimitPaise: null })).status).toBe(403);
    expect(await account(org)).toEqual(lowered);

    await prisma.billingAccount.update({
      where: { id: org.billingAccountId },
      data: { fundingSource: "PERSONAL" },
    });
    const personal = await account(org);
    const invoice = await patch(org, { fundingSource: "INVOICE" });
    expect(await invoice.json()).toMatchObject({
      code: "INVOICE_FUNDING_PLATFORM_ONLY",
    });
    expect(await account(org)).toEqual(personal);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.INVOICE.BILLING_ACCOUNT_UPDATED,
    ]);
  });

  it("leaves INVOICE for WALLET only once no invoice is outstanding, opening the wallet at zero", async () => {
    const org = await seedSponsorOrg();
    const invoice = await prisma.organizationInvoice.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        invoiceNumber: `DBT-${randomUUID().slice(0, 8)}`,
        status: "ISSUED",
        subtotalPaise: BigInt(10_000),
        totalPaise: BigInt(10_000),
        dueDate: daysFromNow(30),
      },
      select: { id: true },
    });

    expect((await patch(org, { fundingSource: "WALLET" })).status).toBe(409);
    expect(await account(org)).toMatchObject({
      fundingSource: "INVOICE",
      walletBalancePaise: null,
    });

    await prisma.organizationInvoice.update({
      where: { id: invoice.id },
      data: { status: "PAID", paidAt: new Date() },
    });
    expect((await patch(org, { fundingSource: "WALLET" })).status).toBe(200);
    expect(await account(org)).toMatchObject({
      fundingSource: "WALLET",
      walletBalancePaise: 0,
    });
    expect(await auditActions(org.orgId)).toEqual(
      [
        AUDIT_ACTIONS.INVOICE.BILLING_ACCOUNT_UPDATED,
        AUDIT_ACTIONS.INVOICE.FUNDING_SOURCE_CHANGED,
      ].sort(),
    );
  });

  it("keeps a funded wallet where it is, and a Manager out altogether", async () => {
    const org = await seedSponsorOrg();
    await prisma.billingAccount.update({
      where: { id: org.billingAccountId },
      data: { fundingSource: "WALLET", walletBalancePaise: BigInt(25_000) },
    });
    const before = await account(org);

    // A licence is the platform's to set up; monthly invoice is too.
    expect((await patch(org, { fundingSource: "LICENSE" })).status).toBe(403);
    const manager = await addMember(org.orgId, "MANAGER");
    signIn(manager.userId);
    expect((await patch(org, { minBalancePaise: 1_000 })).status).toBe(403);

    expect(await account(org)).toEqual(before);
    expect(await auditActions(org.orgId)).toEqual([]);
  });
});
