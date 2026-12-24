/** A privacy complaint from Settings › Account is a support case of its own, on real Postgres. */
import { expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  canCorrespondOnCase,
  caseCorrespondentIds,
  visibleCaseAccess,
} from "../../../lib/support/case-access";
import {
  deliveryPolicyOf,
  emailPolicyRefusal,
} from "../../../lib/email/delivery-policy";
import { readInboxPage } from "../../../lib/support/case-read";
import { supportMonthlyComplianceReport } from "../../../lib/support/case-service";
import { createSupportTicket } from "../../../lib/support/create-ticket";
import { CASE_TOPIC_LABEL } from "../../../lib/support/case-topic";
import { parseInboxFilters } from "../../../lib/support/inbox-query";
import { operatorYearMonth } from "../../../lib/time/operator-zone";
import { seedHost } from "../booking/harness";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { learnerSeat, seedUser } from "../seed";

const caller = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: caller.id } } }),
}));

import { POST } from "../../../app/api/compliance/grievances/route";

const DAY_MS = 24 * 3_600_000;
const COMPLAINT = {
  subject: "My phone number was shown",
  description: "Another learner could see my phone number on the class page.",
};

async function fileAs(userId: string) {
  caller.id = userId;
  const res = await POST(
    new NextRequest("http://localhost/api/compliance/grievances", {
      method: "POST",
      body: JSON.stringify(COMPLAINT),
    }),
  );
  return { status: res.status, body: await res.json() };
}

const caseOf = (referenceNumber: string) =>
  prisma.supportCase.findUniqueOrThrow({ where: { referenceNumber } });

/** The writing transaction of each row: rows one transaction wrote share it. */
async function writerOf(table: "SupportCase" | "EmailOutbox", id: string) {
  const [row] = await prisma.$queryRaw<{ xid: string }[]>(
    Prisma.sql`SELECT xmin::text AS xid FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid`,
  );
  return row?.xid;
}

/** What a viewer outside the case can reach: list rows, a reply, thread notices. */
async function reachOf(
  viewerId: string,
  supportCase: Awaited<ReturnType<typeof caseOf>>,
) {
  const viewer = { userId: viewerId, role: null };
  const access = await visibleCaseAccess(viewer);
  return {
    listed: await prisma.supportCase.count({
      where: { AND: [access.where, { id: supportCase.id }] },
    }),
    corresponds: await canCorrespondOnCase(supportCase, viewer),
    notified: (await caseCorrespondentIds(supportCase)).includes(viewerId),
  };
}

const NO_REACH = { listed: 0, corresponds: false, notified: false };

it("files one privacy case with a reference, the grievance clocks and its receipt in the same transaction, and no grievance row", async () => {
  const staff = await seedUser("STAFF");
  const filer = await seedUser();

  const { status, body } = await fileAs(filer.userId);

  expect(status).toBe(201);
  expect(body.referenceNumber).toMatch(/^FAM-\d{4}-\d{6}$/);
  const filed = await caseOf(body.referenceNumber);
  expect(filed).toMatchObject({
    category: "PRIVACY_COMPLAINT",
    title: COMPLAINT.subject,
    description: COMPLAINT.description,
    requesterUserId: filer.userId,
    submitterUserId: filer.userId,
    ownershipScope: "PERSONAL",
    organizationId: null,
    appointmentId: null,
    activeChannel: "HUMAN",
    status: "OPEN",
    priority: "HIGH",
    deadlinePolicy: "IN-2026-02:GRIEVANCE",
    scopeKey: `PRIVACY_COMPLAINT:${filed.id}`,
  });
  const receivedAt = filed.receivedAt?.getTime() ?? Number.NaN;
  expect(filed.statutoryDueAt?.getTime()).toBe(receivedAt + 7 * DAY_MS);
  expect(filed.ackDueAt?.getTime()).toBe(receivedAt + DAY_MS / 3);
  expect(filed.resolutionDueAt?.getTime()).toBe(receivedAt + 3 * DAY_MS);
  expect(
    await prisma.dpdpGrievance.count({ where: { userId: filer.userId } }),
  ).toBe(0);

  const entityRef = `case-created:${filed.id}`;
  const receipt = await prisma.emailOutbox.findFirstOrThrow({
    where: { entityRef, emailType: "SUPPORT_TICKET_RECEIVED" },
  });
  expect(receipt.recipient).toBe(`${filer.userId}@db-tier.example.invalid`);
  const bells = await prisma.notificationOutbox.findMany({
    where: { entityRef },
  });
  expect(bells.flatMap((bell) => bell.recipients)).toEqual(
    expect.arrayContaining([staff.userId, filer.userId]),
  );
  const writer = await writerOf("SupportCase", filed.id);
  expect(await writerOf("EmailOutbox", receipt.id)).toBe(writer);
  const [bellWriters] = await prisma.$queryRaw<{ xids: string[] }[]>(
    Prisma.sql`SELECT array_agg(DISTINCT xmin::text) AS xids FROM "NotificationOutbox" WHERE "entityRef" = ${entityRef}`,
  );
  expect(bellWriters.xids).toEqual([writer]);

  // The staff queue lists it under its own label, and the monthly report counts it as a grievance.
  const inbox = await readInboxPage(
    parseInboxFilters(
      (key) =>
        ({ view: "all", topic: "privacy", q: body.referenceNumber })[key] ??
        null,
      staff.userId,
    ),
    1,
  );
  const row = inbox.rows.find(
    (item) => item.reference === filed.referenceNumber,
  );
  expect(row?.topic).toBe("privacy");
  expect(CASE_TOPIC_LABEL[row?.topic ?? "other"]).toBe("Privacy complaint");
  const { year, month } = operatorYearMonth(filed.createdAt);
  const report = await supportMonthlyComplianceReport(year, month);
  expect(report.cases.find((c) => c.id === filed.id)?.grievance).toBe(true);
});

/** What the case receipt holds, and what the send-time check answers once the account's address changes. */
async function receiptTerms(
  supportCase: { id: string; referenceNumber: string | null },
  filerId: string,
  caseText: string,
) {
  const receipt = await prisma.emailOutbox.findFirstOrThrow({
    where: {
      entityRef: `case-created:${supportCase.id}`,
      emailType: "SUPPORT_TICKET_RECEIVED",
    },
  });
  const body = `${receipt.htmlBody} ${receipt.textBody}`;
  await prisma.user.update({
    where: { id: filerId },
    data: { email: `moved-${filerId}@db-tier.example.invalid` },
  });
  return {
    deliveryUserId: receipt.deliveryUserId,
    deliveryCategory: receipt.deliveryCategory,
    namesReference: body.includes(String(supportCase.referenceNumber)),
    holdsCaseText: body.includes(caseText),
    afterAddressChange: await emailPolicyRefusal(
      deliveryPolicyOf(receipt),
      receipt.recipient,
      prisma,
      receipt.emailType,
    ),
  };
}

const boundReceiptOf = (filerId: string) => ({
  deliveryUserId: filerId,
  deliveryCategory: null,
  namesReference: true,
  holdsCaseText: false,
  afterAddressChange: "recipient_changed",
});

it("binds the receipt to the filer's account and leaves the complaint text out of it", async () => {
  const filer = await seedUser();
  const { body } = await fileAs(filer.userId);

  expect(
    await receiptTerms(
      await caseOf(body.referenceNumber),
      filer.userId,
      COMPLAINT.description,
    ),
  ).toEqual(boundReceiptOf(filer.userId));
});

it("sends a general ticket's receipt on the same terms", async () => {
  const filer = await seedUser();
  const description = "My invoice shows the wrong billing address.";
  const ticket = await createSupportTicket({
    userId: filer.userId,
    title: "Invoice address",
    description,
    filedBy: "requester",
  });

  expect(await receiptTerms(ticket, filer.userId, description)).toEqual(
    boundReceiptOf(filer.userId),
  );
});

it("takes a second identical filing as a case of its own, as each filing was its own record", async () => {
  const filer = await seedUser();

  const first = await fileAs(filer.userId);
  const second = await fileAs(filer.userId);

  expect([first.status, second.status]).toEqual([201, 201]);
  expect(second.body.referenceNumber).not.toBe(first.body.referenceNumber);
  expect(
    await prisma.supportCase.count({
      where: { requesterUserId: filer.userId, category: "PRIVACY_COMPLAINT" },
    }),
  ).toBe(2);
});

it("keeps an organisation member's complaint from the organisation's operators", async () => {
  const operator = await seedUser("USER", "organisation owner");
  const member = await seedUser("USER", "organisation member");
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${member.userId}` },
  });
  await prisma.orgMembership.createMany({
    data: [
      { userId: operator.userId, organizationId: org.id, role: "OWNER" },
      {
        userId: member.userId,
        organizationId: org.id,
        role: "MEMBER",
        ...(await learnerSeat(member.userId)),
      },
    ],
  });

  const { body } = await fileAs(member.userId);
  const filed = await caseOf(body.referenceNumber);

  expect(filed.organizationId).toBeNull();
  expect(await reachOf(operator.userId, filed)).toEqual(NO_REACH);
  expect(await reachOf(member.userId, filed)).toEqual({
    listed: 1,
    corresponds: true,
    notified: true,
  });
});

it("gives a co-host of the complainant's event no access", async () => {
  const webinar = await seedWebinar();
  const { buyer } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  const coHost = await seedHost();
  const invitation = await prisma.collaborator.create({
    data: {
      webinarPlanId: webinar.planId,
      expertProfileId: coHost.expertProfileId,
      collaboratorType: "WEBINAR",
      role: "CO_HOST",
      tier: "PRESENTER",
      revenueShareBps: 1000,
    },
  });
  await prisma.collaborator.update({
    where: { id: invitation.id },
    data: { status: "ACCEPTED" },
  });

  const { body } = await fileAs(buyer.userId);
  const filed = await caseOf(body.referenceNumber);

  expect(await reachOf(coHost.userId, filed)).toEqual(NO_REACH);
  expect(await reachOf(webinar.host.userId, filed)).toEqual(NO_REACH);
});
