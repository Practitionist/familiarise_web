import prisma, { type Tx } from "@/lib/prisma";
import { overRecipientCap } from "@/lib/email/recipient-cap";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  staffComplaintRefusal,
  type StaffComplaint,
} from "@/schemas/staff-complaint";
import { createGrievanceCaseTx } from "./create-ticket";
import {
  INTAKE_RECEIPT_EMAIL_TYPE,
  resolvePublicIntakeUserId,
  stageExternalIntakeReceiptTx,
} from "./external-requester";

type External = { email: string; name: string; receipt: boolean };
type Prepared = { ownerId: string; external?: External };

/** What the precheck found for a body, read by the run of the same request. */
const prepared = new WeakMap<object, Prepared>();

/** The case title a complaint is filed under. */
function complaintTitle(complaint: StaffComplaint): string {
  return complaint.category === "GRIEVANCE"
    ? `[Grievance] ${complaint.subject}`
    : complaint.subject;
}

/** The arrival staff stated, as one spelling of the instant; null when they said nothing. */
function statedArrival(complaint: StaffComplaint): string | null {
  return complaint.receivedAt
    ? new Date(complaint.receivedAt).toISOString()
    : null;
}

/** Whether the case an intake key already made records this same complaint, by this recorder. */
async function sameComplaint(
  db: Pick<Tx, "supportCase">,
  caseId: string,
  complaint: StaffComplaint,
  recordedById: string,
): Promise<boolean> {
  const earlier = await db.supportCase.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      category: true,
      title: true,
      requesterUserId: true,
      externalRequesterEmail: true,
      externalRequesterName: true,
      messages: {
        where: { seq: 1 },
        select: { body: true, metadata: true },
      },
    },
  });
  const first = earlier.messages[0];
  const metadata = first?.metadata;
  const recorded =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata
      : {};
  const complainant =
    "userId" in complaint.complainant
      ? earlier.requesterUserId === complaint.complainant.userId &&
        earlier.externalRequesterEmail === null
      : earlier.externalRequesterEmail === complaint.complainant.email &&
        earlier.externalRequesterName === complaint.complainant.name;
  return (
    complainant &&
    earlier.category === complaint.category &&
    earlier.title === complaintTitle(complaint) &&
    first?.body === complaint.description &&
    recorded.channel === complaint.channel &&
    recorded.recordedById === recordedById &&
    (recorded.receivedAt ?? null) === statedArrival(complaint)
  );
}

/**
 * Throws when the intake key already made a case: the case itself for a retry of
 * the same complaint (no second row), 409 for the key reused for another one.
 */
async function refuseRecordedIntake(
  db: Pick<Tx, "supportCase">,
  ownerId: string,
  complaint: StaffComplaint,
  recordedById: string,
): Promise<void> {
  const earlier = await db.supportCase.findUnique({
    where: {
      submitterUserId_clientIntakeId: {
        submitterUserId: ownerId,
        clientIntakeId: complaint.clientIntakeId,
      },
    },
    select: { id: true, referenceNumber: true },
  });
  if (!earlier) return;
  if (!(await sameComplaint(db, earlier.id, complaint, recordedById)))
    throw new OpsRefusal(
      "INTAKE_KEY_REUSED",
      "This request key was already used for a different complaint. Reload the dialog and record it again.",
      409,
    );
  throw new OpsRefusal(
    "ALREADY_RECORDED",
    `This complaint is already recorded as ${earlier.referenceNumber}.`,
    200,
    { id: earlier.id, referenceNumber: earlier.referenceNumber },
  );
}

/**
 * Before any audit row: refuses what the door cannot record, answers a retry of
 * an intake key with the case it made (no second row), refuses the key reused for
 * another complaint, and checks a new outside complainant's receipt allowance.
 */
export async function prepareStaffComplaint(ctx: {
  body: StaffComplaint;
  actor: { userId: string };
}): Promise<void> {
  const { body: complaint } = ctx;
  let ownerId: string;
  if ("userId" in complaint.complainant) {
    const user = await prisma.user.findUnique({
      where: { id: complaint.complainant.userId },
      select: { id: true },
    });
    if (!user)
      throw new OpsRefusal(
        "NOT_FOUND",
        "We couldn't find that account. Choose the complainant again.",
        404,
      );
    ownerId = user.id;
  } else {
    ownerId = await resolvePublicIntakeUserId();
  }
  await refuseRecordedIntake(prisma, ownerId, complaint, ctx.actor.userId);
  // After the retry's answer, so a complaint recorded near the 30-day limit still answers its retry.
  const refusal = staffComplaintRefusal(complaint);
  if (refusal) throw new OpsRefusal("VALIDATION_FAILED", refusal, 400);
  if ("userId" in complaint.complainant) {
    prepared.set(complaint, { ownerId });
    return;
  }
  const { email, name } = complaint.complainant;
  // The cap reads Redis, so it is checked before the transaction opens.
  const receipt = !(await overRecipientCap(email, INTAKE_RECEIPT_EMAIL_TYPE));
  prepared.set(complaint, { ownerId, external: { email, name, receipt } });
}

/**
 * Files a complaint staff took by phone or email on `tx`, as the case the
 * complainant would have filed: same reference, receipt, clocks and scope.
 */
export async function recordStaffComplaintTx(
  tx: Tx,
  complaint: StaffComplaint,
  recordedById: string,
): Promise<{ id: string; referenceNumber: string }> {
  const owner = prepared.get(complaint);
  if (!owner)
    throw new Error("recordStaffComplaintTx ran without its precheck");
  const { external } = owner;
  // Submits of one intake key queue here; the later one answers from the committed case, and its throw rolls back the audit row.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`staff-complaint:${owner.ownerId}:${complaint.clientIntakeId}`}, 42))`;
  await refuseRecordedIntake(tx, owner.ownerId, complaint, recordedById);
  const supportCase = await createGrievanceCaseTx(tx, {
    category: complaint.category,
    ownerId: owner.ownerId,
    title: complaintTitle(complaint),
    description: external
      ? `Taken by ${complaint.channel.toLowerCase()} from ${external.name} <${external.email}>\n\n${complaint.description}`
      : complaint.description,
    message: {
      authorUserId: null,
      body: complaint.description,
      metadata: {
        origin: "staff-recorded",
        channel: complaint.channel,
        recordedById,
        ...(complaint.receivedAt
          ? { receivedAt: statedArrival(complaint) }
          : {}),
        ...(external ? { email: external.email, name: external.name } : {}),
      },
    },
    external,
    recordedBy: {
      userId: recordedById,
      clientIntakeId: complaint.clientIntakeId,
      ...(complaint.receivedAt
        ? { receivedAt: new Date(complaint.receivedAt) }
        : {}),
    },
  });
  if (external?.receipt)
    await stageExternalIntakeReceiptTx(tx, {
      caseId: supportCase.id,
      reference: supportCase.referenceNumber,
      to: external.email,
    });
  return { id: supportCase.id, referenceNumber: supportCase.referenceNumber };
}
