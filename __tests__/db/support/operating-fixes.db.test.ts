/** Support operating rules on real Postgres: the receipt acknowledges, resolve notes, follow-ups, retention, staff-recorded complaints. */
import { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  appendSupportCaseTurn,
  createOrReuseSupportCase,
  patchSupportCaseLifecycle,
} from "../../../lib/support/case-service";
import { createSupportTicket } from "../../../lib/support/create-ticket";
import {
  isPresenterOnCase,
  visibleCaseAccess,
} from "../../../lib/support/case-access";
import { readInboxPage } from "../../../lib/support/case-read";
import { parseInboxFilters } from "../../../lib/support/inbox-query";
import { purgeExpiredSupportEvidence } from "../../../lib/support/evidence-retention";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { caseVersion, intakeFor, seedCase, seedUser } from "../seed";

jest.mock("../../../lib/supabase-storage-core", () => ({
  ...jest.requireActual("../../../lib/supabase-storage-core"),
  removeObjects: jest.fn(async () => true),
}));
const operator = { id: "" };
jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../../lib/auth-helpers"),
  requireBackofficeSurface: async () => ({
    session: { user: { id: operator.id, name: "Database tier staff" } },
  }),
}));

const DAY_MS = 24 * 3_600_000;

/** The writing transaction of a row: rows one transaction wrote share it. */
async function writerOf(
  table: "SupportCase" | "SupportCaseMessage",
  id: string,
) {
  const [row] = await prisma.$queryRaw<{ xid: string }[]>(
    Prisma.sql`SELECT xmin::text AS xid FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid`,
  );
  return row?.xid;
}

/** Resolves as staff with the note the customer reads. */
async function resolveWithNote(caseId: string, staffId: string, note: string) {
  return patchSupportCaseLifecycle({
    caseId,
    actorId: staffId,
    expectedUpdatedAt: await caseVersion(caseId),
    status: "RESOLVED",
    closingMessage: note,
  });
}

/** The inbox view rows that name this case, as the staff page reads them. */
async function inboxHas(view: string, staffId: string, reference: string) {
  const page = await readInboxPage(
    parseInboxFilters(
      (key) => ({ view, q: reference })[key as "view" | "q"] ?? null,
      staffId,
    ),
    1,
  );
  return page.rows.some((row) => row.reference === reference);
}

const receiptOf = (caseId: string) =>
  prisma.emailOutbox.count({
    where: {
      entityRef: `case-created:${caseId}`,
      emailType: "SUPPORT_TICKET_RECEIVED",
    },
  });

describe("the automatic receipt is the acknowledgement", () => {
  it("acknowledges a filed case at its receipt, in the write that starts its clocks", async () => {
    const filer = await seedUser();
    const filed = await createSupportTicket({
      userId: filer.userId,
      title: "Payment question",
      description: "Where is my invoice?",
      filedBy: "requester",
    });
    const row = await prisma.supportCase.findUniqueOrThrow({
      where: { id: filed.id },
    });
    expect(await receiptOf(filed.id)).toBe(1);
    expect(row.acknowledgedAt?.toISOString()).toBe(
      row.receivedAt?.toISOString(),
    );
    expect(row.firstAgentReplyAt).toBeNull();
  });

  it("acknowledges an organisation case at the receipt its operators get", async () => {
    const owner = await seedUser("USER", "organisation owner");
    const org = await prisma.organization.create({
      data: { name: "Receipt org", slug: `db-tier-${owner.userId}` },
    });
    await prisma.orgMembership.create({
      data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
    });
    const filed = await createSupportTicket({
      userId: owner.userId,
      title: "Seat billing question",
      description: "Our invoice lists one seat too many.",
      organizationId: org.id,
      ownershipScope: "ORG_BILLING",
      filedBy: "requester",
    });
    const row = await prisma.supportCase.findUniqueOrThrow({
      where: { id: filed.id },
    });
    expect(row.ownershipScope).toBe("ORG_BILLING");
    expect(await receiptOf(filed.id)).toBe(1);
    expect(row.acknowledgedAt?.toISOString()).toBe(
      row.receivedAt?.toISOString(),
    );
  });

  it("acknowledges a guided case when it is handed to a person, and never a system-filed case", async () => {
    const filer = await seedUser();
    const guided = await seedCase(filer.userId, {
      activeChannel: "SELF_SERVE",
    });
    expect(guided.acknowledgedAt).toBeNull();
    const { supportCase: handed } = await createOrReuseSupportCase(
      intakeFor(filer.userId, { activeChannel: "HUMAN" }),
    );
    expect(handed.id).toBe(guided.id);
    expect(handed.acknowledgedAt?.toISOString()).toBe(
      handed.receivedAt?.toISOString(),
    );

    const other = await seedUser();
    const system = await seedCase(other.userId, {
      activeChannel: "HUMAN",
      initialSender: "SYSTEM",
    });
    expect(await receiptOf(system.id)).toBe(0);
    expect(system.acknowledgedAt).toBeNull();
  });
});

describe("a staff resolve tells the customer why", () => {
  it("refuses a resolve with no note and writes the note as a public message in the resolve's transaction", async () => {
    const staff = await seedUser("STAFF");
    const filed = await seedCase((await seedUser()).userId, {
      activeChannel: "HUMAN",
    });
    const refused = await patchSupportCaseLifecycle({
      caseId: filed.id,
      actorId: staff.userId,
      expectedUpdatedAt: await caseVersion(filed.id),
      status: "RESOLVED",
    });
    expect(refused).toMatchObject({ code: "RESOLUTION_NOTE_REQUIRED" });

    const resolved = await resolveWithNote(
      filed.id,
      staff.userId,
      "We refunded the session in full.",
    );
    expect(resolved.ok).toBe(true);
    const note = await prisma.supportCaseMessage.findFirstOrThrow({
      where: { caseId: filed.id, body: "We refunded the session in full." },
    });
    expect(note).toMatchObject({ sender: "AGENT", isInternal: false });
    expect(await writerOf("SupportCaseMessage", note.id)).toBe(
      await writerOf("SupportCase", filed.id),
    );
  });
});

describe("follow-ups stay visible", () => {
  it("keeps a customer's follow-up on a resolved case in the queue and out of auto-close until staff answer", async () => {
    const staff = await seedUser("STAFF");
    const filer = await seedUser();
    const filed = await seedCase(filer.userId, { activeChannel: "HUMAN" });
    await prisma.supportCase.update({
      where: { id: filed.id },
      data: { assignedToId: staff.userId },
    });
    await resolveWithNote(filed.id, staff.userId, "Your invoice is attached.");
    const reference = String(filed.referenceNumber);
    expect(await inboxHas("needs-reply", staff.userId, reference)).toBe(false);

    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: filer.userId,
      sender: "USER",
      body: "The invoice has the wrong address.",
      isInternal: false,
    });
    // Resolved long enough ago that auto-close would take it.
    const longAgo = new Date(Date.now() - 30 * DAY_MS);
    await prisma.supportCase.update({
      where: { id: filed.id },
      data: { resolvedAt: longAgo },
    });
    const { autoCloseWhere } = await import("../../../lib/support/sla-sweep");
    const autoClosable = () =>
      prisma.supportCase.count({
        where: { AND: [{ id: filed.id }, autoCloseWhere(new Date())] },
      });
    for (const view of ["needs-reply", "mine"])
      expect(await inboxHas(view, staff.userId, reference)).toBe(true);
    expect(await autoClosable()).toBe(0);

    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: staff.userId,
      sender: "AGENT",
      body: "Corrected and resent.",
      isInternal: false,
    });
    expect(await inboxHas("needs-reply", staff.userId, reference)).toBe(false);
    expect(await autoClosable()).toBe(1);
  });
});

describe("a co-presenter's access ends with their seat on the team", () => {
  it("lists and opens a learner's case for a presenter, and stops at read time once the seat is removed", async () => {
    const webinar = await seedWebinar();
    const presenter = await seedHost();
    const seat = await prisma.collaborator.create({
      data: {
        webinarPlanId: webinar.planId,
        expertProfileId: presenter.expertProfileId,
        collaboratorType: "WEBINAR",
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    await prisma.collaborator.update({
      where: { id: seat.id },
      data: { status: "ACCEPTED" },
    });
    const filed = await seedCase((await seedUser()).userId, {
      activeChannel: "HUMAN",
      appointmentId: webinar.appointmentId,
    });
    const reach = async () => {
      const access = await visibleCaseAccess({
        userId: presenter.userId,
        role: null,
      });
      return {
        listed: await prisma.supportCase.count({
          where: { AND: [access.where, { id: filed.id }] },
        }),
        opens: await isPresenterOnCase(filed, presenter.userId),
      };
    };
    expect(await reach()).toEqual({ listed: 1, opens: true });

    await prisma.collaborator.update({
      where: { id: seat.id },
      data: { status: "REMOVED" },
    });
    expect(await reach()).toEqual({ listed: 0, opens: false });
  });
});

describe("retention: files 1 year, text 3 years after the last close", () => {
  it("deletes a closed case's files after a year, keeps its text, and scrubs the text after three", async () => {
    const filed = await seedCase((await seedUser()).userId, {
      activeChannel: "HUMAN",
      title: "Retention subject",
      description: "Retention description",
    });
    await prisma.supportCaseAttachment.create({
      data: {
        caseId: filed.id,
        uploadedById: filed.requesterUserId,
        storagePath: `retention/${filed.id}/a.pdf`,
        originalName: "receipt.pdf",
        mimeType: "application/pdf",
        fileSize: 10,
        completedAt: new Date(),
      },
    });
    const now = new Date();
    const closeAt = async (daysAgo: number) =>
      prisma.supportCase.update({
        where: { id: filed.id },
        data: {
          status: "CLOSED",
          closedAt: new Date(now.getTime() - daysAgo * DAY_MS),
        },
      });
    const state = async () => {
      const row = await prisma.supportCase.findUniqueOrThrow({
        where: { id: filed.id },
        include: { attachments: true, events: true },
      });
      return {
        title: row.title,
        fileGone: row.attachments.every((a) => a.deletedAt !== null),
        stages: row.events
          .filter((e) => e.kind === "EVIDENCE_PURGED")
          .map((e) => e.fromValue)
          .sort(),
      };
    };

    await closeAt(200);
    await purgeExpiredSupportEvidence({ limit: 50, now, errors: [] });
    expect(await state()).toEqual({
      title: "Retention subject",
      fileGone: false,
      stages: [],
    });

    await closeAt(400);
    await purgeExpiredSupportEvidence({ limit: 50, now, errors: [] });
    expect(await state()).toEqual({
      title: "Retention subject",
      fileGone: true,
      stages: ["FILES"],
    });

    await closeAt(3 * 366);
    await purgeExpiredSupportEvidence({ limit: 50, now, errors: [] });
    expect(await state()).toEqual({
      title: "Support case",
      fileGone: true,
      stages: ["FILES", "TEXT"],
    });
  });
});

describe("staff record a complaint on someone's behalf", () => {
  const body = (
    complainant: Record<string, string>,
    clientIntakeId: string,
  ) => ({
    category: "PRIVACY_COMPLAINT",
    channel: "PHONE",
    complainant,
    subject: "Caller says their phone number was shown",
    description: "The caller heard their number read out in a class.",
    clientIntakeId,
  });
  const post = async (payload: Record<string, unknown>) => {
    // Loaded here so the rest of the file runs without the door.
    const { POST: recordComplaint } =
      await import("../../../app/api/support/complaints/route");
    const res = await recordComplaint(
      new NextRequest("http://localhost/api/support/complaints", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
    return { status: res.status, body: await res.json() };
  };

  it("files the same case a self-filed complaint makes, once per intake key, bound to the complainant", async () => {
    const staff = await seedUser("STAFF");
    operator.id = staff.userId;
    const complainant = await seedUser();
    const intake = `staff-complaint-${complainant.userId}`;

    const first = await post(body({ userId: complainant.userId }, intake));
    expect(first.status).toBe(201);
    const filed = await prisma.supportCase.findUniqueOrThrow({
      where: { referenceNumber: first.body.referenceNumber },
      include: { messages: true, events: true },
    });
    expect(filed).toMatchObject({
      category: "PRIVACY_COMPLAINT",
      priority: "HIGH",
      status: "OPEN",
      activeChannel: "HUMAN",
      requesterUserId: complainant.userId,
      submitterUserId: complainant.userId,
      ownershipScope: "PERSONAL",
      organizationId: null,
      deadlinePolicy: "IN-2026-02:GRIEVANCE",
      scopeKey: `PRIVACY_COMPLAINT:${filed.id}`,
    });
    expect(filed.acknowledgedAt?.toISOString()).toBe(
      filed.receivedAt?.toISOString(),
    );
    expect(filed.messages[0]).toMatchObject({
      sender: "USER",
      authorUserId: null,
      metadata: {
        origin: "staff-recorded",
        channel: "PHONE",
        recordedById: staff.userId,
      },
    });
    expect(filed.events[0]).toMatchObject({
      kind: "CREATED",
      actorId: staff.userId,
    });
    const receipt = await prisma.emailOutbox.findFirstOrThrow({
      where: {
        entityRef: `case-created:${filed.id}`,
        emailType: "SUPPORT_TICKET_RECEIVED",
      },
    });
    expect(receipt.deliveryUserId).toBe(complainant.userId);

    const retry = await post(body({ userId: complainant.userId }, intake));
    expect(retry).toEqual({ status: 200, body: first.body });
    expect(
      await prisma.supportCase.count({
        where: { requesterUserId: complainant.userId },
      }),
    ).toBe(1);
  });
});
