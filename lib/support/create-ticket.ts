/** Shared case intake and notifications for platform and appointment help. */

import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import type {
  Prisma,
  SupportCaseOwnership,
  SupportIssueType,
  SupportPriority,
  SupportCase,
} from "@prisma/client";
import { newId } from "@/lib/ids/new-id";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { stripCallbackTags } from "@/lib/validation/phone";
import {
  createOrReuseSupportCase,
  stageSupportCaseIntakeTx,
} from "./case-service";
import { supportDeadline, type GrievanceCategory } from "./deadline-policy";
import { allocateTicketReference } from "./reference";
import { receiptAcknowledgement, slaDeadlinesFor } from "./sla";

/**
 * Issue types that describe WHAT HAPPENED IN A SESSION. The platform-level
 * ticket form and the platform intake must not offer them — a user with one of
 * these picks the session first, and the per-appointment flowchart thread
 * routes it (with context) into the queue.
 */
export const SESSION_SCOPED_ISSUE_TYPES: ReadonlySet<SupportIssueType> =
  new Set([
    "EXPERT_NO_SHOW",
    "EXPERT_LATE",
    "SESSION_ENDED_EARLY",
    "SESSION_QUALITY_POOR",
    "COMMUNICATION_ISSUE",
    "WRONG_EXPERT",
    "ACCESS_ISSUE",
    "TIMEZONE_CONFUSION",
    "RESCHEDULING_HELP",
    "WANT_TO_CANCEL",
    "CANCELLATION_ISSUE",
    "DOCUMENT_ISSUE",
  ]);

export interface CreateSupportTicketInput {
  userId: string;
  title: string;
  description: string;
  /** Already Zod-validated; the only source of the callback marker. */
  callbackPhone?: string | null;
  priority?: SupportPriority;
  category?: string | null;
  issueType?: SupportIssueType | null;
  paymentId?: string | null;
  appointmentId?: string | null;
  clientIntakeId?: string;
  /** Org attribution (operator intake / escalated org threads). Null = B2C. */
  organizationId?: string | null;
  /** Callers verify the filer holds the scope's grant on `organizationId`; default PERSONAL. */
  ownershipScope?: SupportCaseOwnership;
  /** Only a ticket the requester filed themselves earns them a "request received" receipt. */
  filedBy: "requester" | "system";
}

/**
 * Create a support ticket + notify the ops queue. Callers own validation and
 * dedup (e.g. the paymentId dedup is a route-level UX decision).
 */
export async function createSupportTicket(
  input: CreateSupportTicketInput,
): Promise<SupportCase & { reused: boolean }> {
  const result = await createOrReuseSupportCase({
    clientIntakeId: input.clientIntakeId,
    requesterUserId: input.userId,
    submitterUserId: input.userId,
    title: input.title,
    description: stripCallbackTags(input.description).trim(),
    initialSender: input.filedBy === "system" ? "SYSTEM" : "USER",
    callbackPhone: input.callbackPhone,
    priority: input.priority,
    category: input.category ?? input.issueType ?? "GENERAL_INQUIRY",
    issueType: input.issueType,
    organizationId: input.organizationId,
    ownershipScope: input.ownershipScope,
    appointmentId: input.appointmentId,
    activeChannel: "HUMAN",
    subjects: input.paymentId
      ? [
          {
            subjectType: "PAYMENT",
            subjectId: input.paymentId,
            isPrimary: true,
          },
        ]
      : undefined,
  });
  return { ...result.supportCase, reused: result.reused };
}

export interface GrievanceCaseInput {
  category: GrievanceCategory;
  /** The account that holds the case: the filer, or the public-intake account for an anonymous filer. */
  ownerId: string;
  title: string;
  description: string;
  message: {
    authorUserId: string | null;
    body: string;
    metadata: Prisma.InputJsonValue;
  };
  /** The stated name and address of a filer without an account, and whether their receipt is staged. */
  external?: { email: string; name: string; receipt: boolean };
  /** The staff member who entered a complaint taken by phone or email, their retry key, and when it arrived if they said. */
  recordedBy?: { userId: string; clientIntakeId: string; receivedAt?: Date };
}

/**
 * A statutory complaint as a case of its own: its own scope (never merged into an open case),
 * a reference, HIGH targets and the GRIEVANCE deadline, with the staff notice and the filer's
 * receipt staged on `tx`.
 */
export async function createGrievanceCaseTx(
  tx: Tx,
  input: GrievanceCaseInput,
): Promise<SupportCase> {
  const now = new Date();
  // Every clock counts from the complaint's arrival; the receipt still acknowledges it now.
  const receivedAt = input.recordedBy?.receivedAt ?? now;
  const caseId = newId();
  const supportCase = await tx.supportCase.create({
    data: {
      id: caseId,
      scopeKey: `${input.category}:${caseId}`,
      clientIntakeId: input.recordedBy?.clientIntakeId ?? null,
      referenceNumber: await allocateTicketReference(tx, now),
      title: input.title,
      description: input.description,
      category: input.category,
      status: "OPEN",
      priority: "HIGH",
      requesterUserId: input.ownerId,
      submitterUserId: input.ownerId,
      activeChannel: "HUMAN",
      externalRequesterEmail: input.external?.email ?? null,
      externalRequesterName: input.external?.name ?? null,
      messageSeq: 1,
      messages: { create: { seq: 1, sender: "USER", ...input.message } },
      events: {
        create: {
          kind: "CREATED",
          toValue: "OPEN",
          actorId: input.recordedBy?.userId ?? input.message.authorUserId,
          note: input.recordedBy?.receivedAt
            ? `Received ${formatOperatorInstant(receivedAt, "dateTime")}, as entered by the staff member who recorded it`
            : null,
        },
      },
      lastMessageAt: now,
      ...slaDeadlinesFor("HIGH", receivedAt),
      ...supportDeadline("GRIEVANCE", receivedAt),
      receivedAt,
      ...(input.external && !input.external.receipt
        ? {}
        : receiptAcknowledgement("USER", now)),
    },
  });
  await stageSupportCaseIntakeTx(tx, supportCase, "USER");
  return supportCase;
}

export async function findRecentOpenEscalation(
  userId: string,
  issueType: SupportIssueType,
  organizationId: string | null,
): Promise<SupportCase | null> {
  return prisma.supportCase.findFirst({
    where: {
      requesterUserId: userId,
      submitterUserId: userId,
      issueType,
      organizationId,
      status: { in: ["OPEN", "IN_PROGRESS", "ESCALATED"] },
      deletedAt: null,
      createdAt: { gte: new Date(Date.now() - 30 * 60_000) },
    },
    orderBy: { createdAt: "desc" },
  });
}

export function raiseReusedTicketToHigh(db: PrismaLike, ticketId: string) {
  return db.supportCase.updateMany({
    where: {
      id: ticketId,
      closedAt: null,
      deletedAt: null,
      priority: { in: ["LOW", "MEDIUM"] },
    },
    data: { priority: "HIGH" },
  });
}

export interface CreateOutboundStaffSupportTicketInput {
  staffUserId: string;
  staffUserName: string | null | undefined;
  targetLookup: string;
  title: string;
  description: string;
  priority?: SupportPriority;
  category?: string | null;
  issueType?: SupportIssueType | null;
  organizationId?: string | null;
  paymentId?: string | null;
}

export async function createOutboundStaffSupportTicket(
  input: CreateOutboundStaffSupportTicketInput,
): Promise<SupportCase | null> {
  const targetUser = input.targetLookup.includes("@")
    ? await prisma.user.findFirst({
        where: { email: { equals: input.targetLookup, mode: "insensitive" } },
        select: { id: true },
      })
    : await prisma.user.findUnique({
        where: { id: input.targetLookup },
        select: { id: true },
      });
  if (!targetUser) return null;
  const [membership, payment] = await Promise.all([
    input.organizationId
      ? prisma.orgMembership.findFirst({
          where: {
            organizationId: input.organizationId,
            userId: targetUser.id,
            status: "ACTIVE",
          },
          select: { organizationId: true },
        })
      : null,
    input.paymentId
      ? prisma.payment.findFirst({
          where: { id: input.paymentId, userId: targetUser.id },
          select: { id: true },
        })
      : null,
  ]);
  if ((input.organizationId && !membership) || (input.paymentId && !payment))
    throw new Error("Support subject does not belong to the requester");
  const result = await createOrReuseSupportCase({
    requesterUserId: targetUser.id,
    submitterUserId: targetUser.id,
    initialSender: "AGENT",
    initialAuthorUserId: input.staffUserId,
    title: input.title,
    description: stripCallbackTags(input.description).trim(),
    priority: input.priority,
    category: input.category ?? input.issueType ?? "GENERAL_INQUIRY",
    issueType: input.issueType,
    organizationId: membership?.organizationId ?? null,
    activeChannel: "HUMAN",
    subjects: payment
      ? [{ subjectType: "PAYMENT", subjectId: payment.id, isPrimary: true }]
      : undefined,
  });
  const supportCase = result.supportCase;
  return supportCase;
}
