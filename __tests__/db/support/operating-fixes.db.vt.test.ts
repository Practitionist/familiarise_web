/** Support operating rules on real Postgres: the receipt acknowledges, resolve notes, follow-ups, retention, staff-recorded complaints. */
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  appendSupportCaseTurn,
  createOrReuseSupportCase,
  patchSupportCaseLifecycle,
  readSupportCaseForViewer,
} from "../../../lib/support/case-service";
import { createSupportTicket } from "../../../lib/support/create-ticket";
import { visibleCaseAccess } from "../../../lib/support/case-access";
import { readInboxPage } from "../../../lib/support/case-read";
import { patchCaseAndNotify } from "../../../lib/support/case-patch";
import { readOwnSupportCase } from "../../../lib/support/own-case-read";
import { OwnTicketCaseSchema } from "../../../components/support/own-case-schema";
import {
  EXTERNAL_EMAIL_VERIFIED,
  confirmExternalRequesterEmail,
  externalEmailToken,
} from "../../../lib/support/external-requester";
import { reportSentryError } from "../../../lib/observability/report";
import { overRecipientCap } from "../../../lib/email/recipient-cap";
import { flushNotificationsAfter } from "../../../lib/novu/stage-then-attempt";
import { parseInboxFilters } from "../../../lib/support/inbox-query";
import { purgeExpiredSupportEvidence } from "../../../lib/support/evidence-retention";
import {
  futureAt,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { slaStateOf } from "../../../lib/support/sla";
import { formatOperatorInstant } from "../../../lib/time/operator-zone";
import { seedWebinar } from "../booking/harness-seats";
import {
  caseVersion,
  intakeFor,
  lockReferenceCounter,
  raceBehindLock,
  seedCase,
  seedUser,
  settledValues,
  waitForLockWaiters,
} from "../seed";

vi.mock("../../../lib/supabase-storage-core", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/supabase-storage-core")
  >("../../../lib/supabase-storage-core")),
  removeObjects: vi.fn(async () => true),
}));
// Nothing here sends: an after-commit attempt would reach the bell and mail vendors.
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/email/recipient-cap", () => ({
  overRecipientCap: vi.fn(async () => false),
}));
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryError: vi.fn(),
}));
/** The next email staged to `to` waits here until released, holding its transaction open. */
const held = vi.hoisted(() => ({
  to: "",
  reached: () => {},
  release: Promise.resolve(),
}));
vi.mock("../../../lib/email/deliver", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/email/deliver")
  >("../../../lib/email/deliver");
  return {
    ...actual,
    stage: async (message: { to: string }, ...rest: unknown[]) => {
      if (held.to && message.to === held.to) {
        held.to = "";
        held.reached();
        await held.release;
      }
      return actual.stage(message, ...rest);
    },
  };
});
function holdNextEmailTo(to: string) {
  let release = () => {};
  const reached = new Promise<void>((resolve) => {
    held.reached = resolve;
  });
  held.release = new Promise<void>((resolve) => {
    release = resolve;
  });
  held.to = to;
  return { reached, release };
}
const operator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: operator.id, name: "Database tier staff", role: "STAFF" },
    },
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

  it("tells an account requester once, in the resolve's transaction, without the note's text", async () => {
    const staff = await seedUser("STAFF");
    const filer = await seedUser();
    const filed = await seedCase(filer.userId, { activeChannel: "HUMAN" });
    const note = "Refund 4471 went back to your card today.";
    const result = await patchCaseAndNotify(
      {
        caseId: filed.id,
        actorId: staff.userId,
        expectedUpdatedAt: await caseVersion(filed.id),
        status: "RESOLVED",
        closingMessage: note,
      },
      { actorRole: "STAFF", freshSession: true },
    );
    expect(result.ok).toBe(true);
    const emails = await prisma.emailOutbox.findMany({
      where: {
        recipient: `${filer.userId}@db-tier.example.invalid`,
        emailType: { in: ["SUPPORT_TICKET_UPDATE", "SUPPORT_TICKET_RESPONSE"] },
      },
    });
    expect(emails).toHaveLength(1);
    expect(`${emails[0].textBody} ${emails[0].htmlBody}`).not.toContain(note);
    const [row] = await prisma.$queryRaw<{ xid: string }[]>(
      Prisma.sql`SELECT xmin::text AS xid FROM "EmailOutbox" WHERE id = ${emails[0].id}::uuid`,
    );
    expect(row.xid).toBe(await writerOf("SupportCase", filed.id));
    expect(flushNotificationsAfter).not.toHaveBeenCalled();
  });
});

/** A learner's case on a webinar whose accepted co-host is a presenter on it. */
async function seedPresenterCase() {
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
  const learner = await seedUser();
  const filed = await seedCase(learner.userId, {
    activeChannel: "HUMAN",
    appointmentId: webinar.appointmentId,
  });
  return { presenter, filed, learner, webinar };
}

const autoClosable = async (caseId: string) => {
  const { autoCloseWhere } = await import("../../../lib/support/sla-sweep");
  return prisma.supportCase.count({
    where: { AND: [{ id: caseId }, autoCloseWhere(new Date())] },
  });
};

/** Moves the resolution far enough back that auto-close would take the case. */
const resolvedLongAgo = (caseId: string) =>
  prisma.supportCase.update({
    where: { id: caseId },
    data: { resolvedAt: new Date(Date.now() - 30 * DAY_MS) },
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
    await resolvedLongAgo(filed.id);
    for (const view of ["needs-reply", "mine"])
      expect(await inboxHas(view, staff.userId, reference)).toBe(true);
    expect(await autoClosable(filed.id)).toBe(0);

    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: staff.userId,
      sender: "AGENT",
      body: "Corrected and resent.",
      isInternal: false,
    });
    expect(await inboxHas("needs-reply", staff.userId, reference)).toBe(false);
    expect(await autoClosable(filed.id)).toBe(1);
  });

  it("keeps a follow-up pending when staff repeat the resolved status, so the resolution time stands", async () => {
    const staff = await seedUser("STAFF");
    const filer = await seedUser();
    const filed = await seedCase(filer.userId, { activeChannel: "HUMAN" });
    await resolveWithNote(filed.id, staff.userId, "Your invoice is attached.");
    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: filer.userId,
      sender: "USER",
      body: "The invoice has the wrong address.",
      isInternal: false,
    });
    await resolvedLongAgo(filed.id);
    const resolvedAt = async () =>
      (
        await prisma.supportCase.findUniqueOrThrow({ where: { id: filed.id } })
      ).resolvedAt?.toISOString();
    const before = await resolvedAt();

    expect(
      await patchSupportCaseLifecycle({
        caseId: filed.id,
        actorId: staff.userId,
        expectedUpdatedAt: await caseVersion(filed.id),
        status: "RESOLVED",
        priority: "HIGH",
      }),
    ).toMatchObject({ ok: true });
    expect(await resolvedAt()).toBe(before);
    const reference = String(filed.referenceNumber);
    expect(await inboxHas("needs-reply", staff.userId, reference)).toBe(true);
    expect(await autoClosable(filed.id)).toBe(0);
  });

  it("hands a resolved guided case to a person when the customer follows up, so the customer and the queue agree", async () => {
    const staff = await seedUser("STAFF");
    const filer = await seedUser();
    const guided = await seedCase(filer.userId, {
      activeChannel: "SELF_SERVE",
    });
    await prisma.supportCase.update({
      where: { id: guided.id },
      data: { status: "RESOLVED", resolvedAt: new Date(Date.now() - 60_000) },
    });
    await appendSupportCaseTurn({
      caseId: guided.id,
      authorUserId: filer.userId,
      sender: "USER",
      body: "The answer did not cover my refund.",
      isInternal: false,
    });
    const row = await prisma.supportCase.findUniqueOrThrow({
      where: { id: guided.id },
    });
    expect(row).toMatchObject({ activeChannel: "HUMAN", status: "RESOLVED" });
    expect(row.receivedAt).not.toBeNull();
    expect(row.acknowledgedAt?.toISOString()).toBe(
      row.receivedAt?.toISOString(),
    );
    expect(await receiptOf(guided.id)).toBe(1);
    expect(
      await inboxHas(
        "needs-reply",
        staff.userId,
        String(guided.referenceNumber),
      ),
    ).toBe(true);
    expect(await readOwnSupportCase(guided.id, filer.userId)).toMatchObject({
      followUpPending: true,
    });
  });
});

describe("a co-presenter has no access to a case another person opened about the plan", () => {
  /** Every door a viewer could reach a case through: the lists, the customer page, the case page and its messages. */
  async function reachOf(userId: string, caseId: string) {
    const access = await visibleCaseAccess({ userId, role: null });
    const viewer = {
      userId,
      isStaff: false,
      role: null,
      canReadPayments: false,
      canReadContact: false,
    };
    return {
      listed: await prisma.supportCase.count({
        where: { AND: [access.where, { id: caseId }] },
      }),
      customerPage: (await readOwnSupportCase(caseId, userId)) !== null,
      casePage: (await readSupportCaseForViewer(caseId, viewer)) !== null,
    };
  }
  const NO_REACH = { listed: 0, customerPage: false, casePage: false };

  it("keeps a seated co-presenter out of every door and every notice, as the plan's host already is", async () => {
    const staff = await seedUser("STAFF");
    const { presenter, filed, learner, webinar } = await seedPresenterCase();
    expect(await reachOf(presenter.userId, filed.id)).toEqual(NO_REACH);
    expect(await reachOf(webinar.host.userId, filed.id)).toEqual(NO_REACH);

    // The learner writes, staff answer and resolve: none of it reaches the co-presenter.
    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: learner.userId,
      sender: "USER",
      body: "The co-host talked over the whole session.",
      isInternal: false,
    });
    await appendSupportCaseTurn({
      caseId: filed.id,
      authorUserId: staff.userId,
      sender: "AGENT",
      body: "We are looking into it.",
      isInternal: false,
    });
    await resolveWithNote(filed.id, staff.userId, "We spoke to the host.");
    const bells = await prisma.notificationOutbox.findMany({
      where: { entityRef: { contains: filed.id } },
      select: { recipients: true },
    });
    expect(bells.length).toBeGreaterThan(0);
    expect(bells.flatMap((bell) => bell.recipients)).not.toContain(
      presenter.userId,
    );
    expect(
      await prisma.emailOutbox.count({
        where: { recipient: `${presenter.userId}@db-tier.example.invalid` },
      }),
    ).toBe(0);
  });

  it("keeps a co-presenter's own case about the plan fully theirs", async () => {
    const { presenter, webinar } = await seedPresenterCase();
    const own = await seedCase(presenter.userId, {
      activeChannel: "HUMAN",
      appointmentId: webinar.appointmentId,
    });
    expect(await reachOf(presenter.userId, own.id)).toEqual({
      listed: 1,
      customerPage: true,
      casePage: true,
    });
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

    // Staff reopen it, a file and a message arrive, and it closes again.
    await prisma.supportCase.update({
      where: { id: filed.id },
      data: { status: "OPEN", closedAt: null },
    });
    await prisma.supportCaseAttachment.create({
      data: {
        caseId: filed.id,
        uploadedById: filed.requesterUserId,
        storagePath: `retention/${filed.id}/b.pdf`,
        originalName: "second-receipt.pdf",
        mimeType: "application/pdf",
        fileSize: 10,
        completedAt: new Date(),
      },
    });
    await prisma.supportCaseMessage.create({
      data: {
        caseId: filed.id,
        seq: 99,
        sender: "USER",
        body: "A new message after the reopen",
        isInternal: false,
        authorUserId: filed.requesterUserId,
      },
    });
    const purged = async () => {
      const errors: string[] = [];
      const result = await purgeExpiredSupportEvidence({
        limit: 50,
        now,
        errors,
      });
      expect(errors).toEqual([]);
      return result;
    };
    const bodies = async () =>
      (
        await prisma.supportCaseMessage.findMany({
          where: { caseId: filed.id },
        })
      ).map((m) => m.body);

    await closeAt(400);
    // Only the new file goes; the one purged earlier is not counted again.
    expect(await purged()).toMatchObject({ filesDeleted: 1 });
    expect((await state()).fileGone).toBe(true);
    expect(await bodies()).toContain("A new message after the reopen");

    await closeAt(3 * 366);
    expect(await purged()).toMatchObject({ filesDeleted: 0 });
    expect(await bodies()).not.toContain("A new message after the reopen");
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
    reason: "Complaint taken by phone",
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
      { params: Promise.resolve({}) },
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
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({
      id: first.body.id,
      referenceNumber: first.body.referenceNumber,
    });
    const reused = await post({
      ...body({ userId: complainant.userId }, intake),
      description: "A different complaint under the same key.",
    });
    expect(reused).toMatchObject({
      status: 409,
      body: { code: "INTAKE_KEY_REUSED" },
    });
    expect(
      await prisma.supportCase.count({
        where: { requesterUserId: complainant.userId },
      }),
    ).toBe(1);
    // One audit row for the one case the door made.
    expect(
      await prisma.opsActionLog.count({
        where: { targetId: filed.id, actorUserId: staff.userId },
      }),
    ).toBe(1);
  });

  it("counts every clock from the time staff say a complaint arrived, and records who entered it", async () => {
    const staff = await seedUser("STAFF");
    operator.id = staff.userId;
    const complainant = await seedUser();
    const DAY = 86_400_000;
    const receivedAt = new Date(Date.now() - 4 * DAY);
    receivedAt.setUTCSeconds(0, 0);
    const early = await post({
      ...body({ userId: complainant.userId }, `early-${complainant.userId}`),
      receivedAt: new Date(Date.now() - 31 * DAY).toISOString(),
    });
    expect(early).toMatchObject({
      status: 400,
      body: { code: "VALIDATION_FAILED" },
    });

    const recorded = await post({
      ...body({ userId: complainant.userId }, `late-${complainant.userId}`),
      receivedAt: receivedAt.toISOString(),
    });
    expect(recorded.status).toBe(201);
    const filed = await prisma.supportCase.findUniqueOrThrow({
      where: { referenceNumber: recorded.body.referenceNumber },
      include: { events: true },
    });
    const at = (ms: number) => new Date(receivedAt.getTime() + ms);
    expect(filed).toMatchObject({
      receivedAt,
      ackDueAt: at(8 * 3_600_000),
      resolutionDueAt: at(3 * DAY),
      statutoryDueAt: at(7 * DAY),
    });
    // The receipt acknowledges it now, after its target: late, with no special case.
    expect(filed.acknowledgedAt!.getTime()).toBeGreaterThan(
      filed.ackDueAt!.getTime(),
    );
    expect(slaStateOf({ ...filed, reopenedAt: null })).toMatchObject({
      ackBreached: false,
      resolutionBreached: true,
    });
    expect(filed.events).toEqual([
      expect.objectContaining({
        kind: "CREATED",
        actorId: staff.userId,
        note: expect.stringContaining(
          formatOperatorInstant(receivedAt, "dateTime"),
        ),
      }),
    ]);
  });

  it("answers a retry with the recorded case after its arrival passes the 30-day limit, and refuses the key with the arrival left out", async () => {
    const staff = await seedUser("STAFF");
    operator.id = staff.userId;
    const complainant = await seedUser();
    const HOUR = 3_600_000;
    const stated = {
      ...body({ userId: complainant.userId }, `limit-${complainant.userId}`),
      receivedAt: new Date(Date.now() - 30 * 24 * HOUR + HOUR).toISOString(),
    };
    const recorded = await post(stated);
    expect(recorded.status).toBe(201);

    const { receivedAt: _arrival, ...unstated } = stated;
    expect(await post(unstated)).toMatchObject({
      status: 409,
      body: { code: "INTAKE_KEY_REUSED" },
    });

    vi.useFakeTimers({
      now: Date.now() + 2 * HOUR,
      toNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    try {
      expect(await post(stated)).toMatchObject({
        status: 200,
        body: { referenceNumber: recorded.body.referenceNumber },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  /** Staff record an outside complainant's grievance; the second post is a retry of the first. */
  async function recordOutsideComplaint() {
    const staff = await seedUser("STAFF");
    operator.id = staff.userId;
    const outside = {
      name: "Database tier outsider",
      email: `outside-${staff.userId}@db-tier.example.invalid`,
    };
    const payload = {
      ...body(outside, `outside-${staff.userId}`),
      category: "GRIEVANCE",
    };
    const first = await post(payload);
    expect(first.status).toBe(201);
    expect((await post(payload)).status).toBe(200);
    const filed = await prisma.supportCase.findUniqueOrThrow({
      where: { referenceNumber: first.body.referenceNumber },
    });
    return { staff, email: outside.email, filed };
  }
  const resolveAsStaff = async (
    caseId: string,
    staffId: string,
    note: string,
  ) =>
    patchCaseAndNotify(
      {
        caseId,
        actorId: staffId,
        expectedUpdatedAt: await caseVersion(caseId),
        status: "RESOLVED",
        closingMessage: note,
      },
      { actorRole: "STAFF", freshSession: true },
    );
  /** Every email staged to the outside address that carries `text`. */
  const emailsCarrying = async (email: string, text: string) =>
    (await prisma.emailOutbox.findMany({ where: { recipient: email } })).filter(
      (row) => row.textBody?.includes(text),
    ).length;

  it.each([
    ["the same complaint", "", 200],
    ["another complaint", " It happened twice.", 409],
  ] as const)(
    "answers two submits of one intake key racing each other with one case, when the second is %s",
    async (_, extra, loserStatus) => {
      const staff = await seedUser("STAFF");
      operator.id = staff.userId;
      vi.mocked(reportSentryError, { deep: true }).mockClear();
      const complainant = await seedUser();
      const payload = body(
        { userId: complainant.userId },
        `race-${complainant.userId}`,
      );
      const second = { ...payload, description: payload.description + extra };
      const { fulfilled, rejected } = settledValues(
        await raceBehindLock(await lockReferenceCounter(), [
          () => post(payload),
          () => post(second),
        ]),
      );
      expect(rejected).toEqual([]);
      expect(fulfilled.map((r) => r.status).sort()).toEqual(
        [201, loserStatus].sort(),
      );
      expect(
        await prisma.supportCase.count({
          where: { requesterUserId: complainant.userId },
        }),
      ).toBe(1);
      expect(
        await prisma.opsActionLog.count({
          where: { actorUserId: staff.userId },
        }),
      ).toBe(1);
      expect(reportSentryError).not.toHaveBeenCalled();
    },
  );

  it("checks an outside complainant's receipt allowance once, not on a retry, and sends a confirmed outside complainant the resolution note", async () => {
    vi.mocked(overRecipientCap, { deep: true }).mockClear();
    const { staff, email, filed } = await recordOutsideComplaint();
    expect(overRecipientCap).toHaveBeenCalledTimes(1);
    await prisma.supportCaseEvent.create({
      data: {
        caseId: filed.id,
        kind: "VISIBILITY_CHANGED",
        toValue: EXTERNAL_EMAIL_VERIFIED,
      },
    });
    const note = "We have refunded the charge you described.";
    expect(await resolveAsStaff(filed.id, staff.userId, note)).toMatchObject({
      ok: true,
    });
    const updates = await prisma.emailOutbox.findMany({
      where: {
        recipient: email,
        emailType: { in: ["SUPPORT_TICKET_UPDATE", "SUPPORT_TICKET_RESPONSE"] },
      },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0].textBody).toContain(note);
  });

  it.each(["the resolve", "the confirmation"] as const)(
    "sends the resolution note once when an outside complainant confirms their address while staff resolve, %s first",
    async (first) => {
      const { staff, email, filed } = await recordOutsideComplaint();
      const note = `Refunded in full (${first}).`;
      const issuedAt = Date.now();
      const confirm = () =>
        confirmExternalRequesterEmail({
          caseId: filed.id,
          token: externalEmailToken(filed.id, email, issuedAt),
          issuedAt,
        });
      const resolve = () => resolveAsStaff(filed.id, staff.userId, note);
      // The first writer stops at its email to the complainant, its transaction open.
      const hold = holdNextEmailTo(email);
      const [leader, follower] =
        first === "the resolve" ? [resolve, confirm] : [confirm, resolve];
      const led = leader();
      await hold.reached;
      const followed = follower();
      // The follower queues on the case row; without that lock it runs straight through.
      await Promise.race([followed, waitForLockWaiters(1)]);
      hold.release();
      await Promise.all([led, followed]);

      expect(await emailsCarrying(email, note)).toBe(1);
    },
  );
});

describe("the customer's case page shows the case's refund", () => {
  /** A learner's filed case with one approved remedy and its refund row on their paid booking. */
  async function caseWithRefund(sent: {
    amountPaise: number;
    status: "PENDING" | "SUCCEEDED";
    paymentIntent?: string;
  }) {
    const staff = await seedUser("STAFF");
    const learner = await seedConsultee();
    const { appointmentId, payment } = await seedOneToOne(
      "consultation",
      await seedHost(),
      learner,
      { startsAt: futureAt(3, 9), endsAt: futureAt(3, 10) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    const filed = await seedCase(learner.userId, {
      activeChannel: "HUMAN",
      appointmentId,
    });
    if (sent.paymentIntent) {
      await prisma.payment.update({
        where: { id: payment!.id },
        data: { paymentIntent: `${sent.paymentIntent}${filed.id}` },
      });
    }
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment!.id,
        amountPaise: BigInt(sent.amountPaise),
        status: sent.status,
        refundId: `case_refund_${filed.id}`,
        paymentGateway: "RAZORPAY",
      },
    });
    const recommend = (refundId: string | null, clientActionId: string) =>
      prisma.supportFinancialRecommendation.create({
        data: {
          caseId: filed.id,
          paymentId: payment!.id,
          proposedById: staff.userId,
          clientActionId,
          amountPaise: BigInt(40_000),
          reason: "The session did not happen",
          decidedAt: new Date(),
          decidedById: staff.userId,
          isApproved: true,
          refundId,
        },
      });
    await recommend(refund.id, "approved-sent");
    // Approved but not sent yet: not on its way.
    await recommend(null, "approved-unsent");
    // What the customer's page receives: the reader's output through the client schema.
    const refunds = async () => {
      const own = await readOwnSupportCase(filed.id, learner.userId);
      return OwnTicketCaseSchema.parse(JSON.parse(JSON.stringify(own))).refunds;
    };
    return { filed, refund, refunds };
  }

  it("says a sent refund is on its way, then the day it settled, and nothing for a failed one", async () => {
    const { filed, refund, refunds } = await caseWithRefund({
      amountPaise: 40_000,
      status: "PENDING",
    });

    expect(await refunds()).toEqual([
      {
        id: refund.id,
        amountPaise: 40_000,
        returnedTo: "BANK",
        state: "ON_ITS_WAY",
        settledAt: null,
      },
    ]);

    const settledAt = new Date(Date.now() - 3_600_000);
    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: "SUCCEEDED", cascadedAt: settledAt },
    });
    expect(await refunds()).toEqual([
      {
        id: refund.id,
        amountPaise: 40_000,
        returnedTo: "BANK",
        state: "REFUNDED",
        settledAt: settledAt.toISOString(),
      },
    ]);

    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: "FAILED", failedAt: new Date() },
    });
    expect(await refunds()).toEqual([]);
    // Another account never reads it.
    expect(
      await readOwnSupportCase(filed.id, (await seedUser()).userId),
    ).toBeNull();
  });

  it.each([
    ["ORGANISATION", "org_wallet_", 40_000],
    ["CREDITS", "free_", 0],
  ] as const)(
    "says %s for a refund that reaches no bank of the learner's",
    async (returnedTo, paymentIntent, amountPaise) => {
      const { refunds } = await caseWithRefund({
        amountPaise,
        status: "SUCCEEDED",
        paymentIntent,
      });

      expect(await refunds()).toEqual([
        expect.objectContaining({ returnedTo, state: "REFUNDED" }),
      ]);
    },
  );
});
