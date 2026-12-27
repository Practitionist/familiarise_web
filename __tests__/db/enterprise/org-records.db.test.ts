/**
 * The records pages' reads against a real database: the Activity log's filter
 * values and Who filter stay inside the reader's rows, and a page of the Data
 * permissions register carries names, a true total and who was asked to stop.
 */
import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";

import { describeConsentRows } from "../../../lib/enterprise/consent-register";
import { auditFilterOptions } from "../../../lib/enterprise/audit-filter-options";
import {
  auditActorWhere,
  auditRowScope,
  PLATFORM_ACTOR,
} from "../../../lib/enterprise/audit-visibility";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { getWorkspaceBillingRollup } from "../../../lib/data/org-workspace";
import prisma from "../../../lib/prisma";
import { seedOrgWithExpert } from "./harness-org";

afterAll(() => prisma.$disconnect());

it("offers only the people and actions in the rows a role reads", async () => {
  const org = await seedOrgWithExpert();
  const row = (
    actorOrgMembershipId: string | null,
    category: "MEMBER" | "INVOICE",
    action: string,
  ) => ({
    organizationId: org.orgId,
    actorOrgMembershipId,
    category,
    action,
    description: action,
  });
  await prisma.orgAuditLog.createMany({
    data: [
      row(org.ownerMembershipId, "MEMBER", "MEMBER_ADDED"),
      row(org.memberId, "INVOICE", "INVOICE_PAID"),
      row("__admin_stub_someone", "INVOICE", "INVOICE_ISSUED"),
    ],
  });

  const support = await auditFilterOptions(
    org.orgId,
    auditRowScope("SUPPORT") ?? {},
  );
  expect(support.people.map((p) => p.id)).toEqual([org.ownerMembershipId]);
  expect(support.actions.map((a) => a.action)).toEqual(["MEMBER_ADDED"]);

  const owner = await auditFilterOptions(
    org.orgId,
    auditRowScope("OWNER") ?? {},
  );
  expect(owner.people.map((p) => p.id)).toContain(PLATFORM_ACTOR);
  expect(
    await prisma.orgAuditLog.findMany({
      where: { organizationId: org.orgId, ...auditActorWhere(PLATFORM_ACTOR) },
      select: { action: true },
    }),
  ).toEqual([{ action: "INVOICE_ISSUED" }]);
});

it("names each consent and says when the member was asked to stop", async () => {
  const org = await seedOrgWithExpert();
  const grantedAt = new Date("2026-06-01T00:00:00Z");
  const noted = new Date("2026-07-01T00:00:00Z");
  await prisma.orgAuditLog.create({
    data: {
      organizationId: org.orgId,
      targetOrgMembershipId: org.memberId,
      category: "CONSENT",
      action: AUDIT_ACTIONS.CONSENT.CONSENT_WITHDRAWAL_REQUESTED,
      description: "Asked to stop",
      details: { purposeCode: "SESSION_BOOKING" },
      createdAt: noted,
    },
  });
  const consent = {
    userId: org.host.userId,
    purposeCodes: ["SESSION_BOOKING"],
    grantedAt,
    withdrawnAt: null,
  };

  const [standing, regranted, withdrawn] = await describeConsentRows(
    org.orgId,
    [
      consent,
      { ...consent, grantedAt: new Date("2026-08-01T00:00:00Z") },
      { ...consent, withdrawnAt: noted },
    ],
  );

  expect(standing.askedAt).toEqual(noted);
  expect(standing.member?.email).toBeTruthy();
  expect(regranted.askedAt).toBeNull();
  expect(withdrawn.askedAt).toBeNull();
});

it("owes what is left of an invoice after a credit note and a part payment", async () => {
  const org = await seedOrgWithExpert();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.orgId,
      billingEmail: "accounts@sample.example",
      fundingSource: "INVOICE",
    },
    select: { id: true },
  });
  await prisma.organization.update({
    where: { id: org.orgId },
    data: { canSponsor: true, billingAccountId: account.id },
  });
  const ref = () => randomUUID().slice(0, 8);
  const invoice = await prisma.organizationInvoice.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: account.id,
      invoiceNumber: `DB-${ref()}`,
      status: "OVERDUE",
      subtotalPaise: BigInt(10_000),
      totalPaise: BigInt(10_000),
      dueDate: new Date("2026-06-01T00:00:00Z"),
    },
    select: { id: true },
  });
  const forInvoice = { organizationId: org.orgId, invoiceId: invoice.id };
  await prisma.creditNote.create({
    data: {
      ...forInvoice,
      creditNoteNumber: `CN-${ref()}`,
      gatewayRefundId: `rfnd_${ref()}`,
      status: "ISSUED",
      issuedAt: new Date("2026-06-02T00:00:00Z"),
      subtotalPaise: BigInt(3_000),
      totalPaise: BigInt(3_000),
    },
  });
  await prisma.organizationInvoiceReceipt.create({
    data: {
      ...forInvoice,
      amountPaise: BigInt(2_000),
      method: "BANK_TRANSFER",
      reference: ref(),
      receivedOn: new Date("2026-06-03T00:00:00Z"),
    },
  });

  const { perOrg } = await getWorkspaceBillingRollup(org.ownerUserId);
  expect(perOrg).toEqual([
    expect.objectContaining({
      outstandingPaise: 5_000,
      outstandingCount: 1,
      overdueCount: 1,
    }),
  ]);
});
