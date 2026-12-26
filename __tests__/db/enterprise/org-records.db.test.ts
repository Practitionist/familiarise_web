/**
 * The records pages' reads against a real database: the Activity log's filter
 * values and Who filter stay inside the reader's rows, and a page of the Data
 * permissions register carries names, a true total and who was asked to stop.
 */
import { afterAll, expect, it } from "vitest";

import { describeConsentRows } from "../../../lib/enterprise/consent-register";
import { auditFilterOptions } from "../../../lib/enterprise/audit-filter-options";
import {
  auditActorWhere,
  auditRowScope,
  PLATFORM_ACTOR,
} from "../../../lib/enterprise/audit-visibility";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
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
