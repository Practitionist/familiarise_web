import prisma from "@/lib/prisma";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { overRecipientCap } from "@/lib/email/recipient-cap";
import type { StaffComplaint } from "@/schemas/staff-complaint";
import { createGrievanceCaseTx } from "./create-ticket";
import {
  INTAKE_RECEIPT_EMAIL_TYPE,
  resolvePublicIntakeUserId,
  stageExternalIntakeReceiptTx,
} from "./external-requester";

export type RecordedComplaint = {
  id: string;
  referenceNumber: string;
  replayed: boolean;
};

/** The holder of the case: the complainant's account, or the public-intake account for a person without one. */
async function complaintOwner(complaint: StaffComplaint) {
  if ("userId" in complaint.complainant) {
    const user = await prisma.user.findUnique({
      where: { id: complaint.complainant.userId },
      select: { id: true },
    });
    return user && { ownerId: user.id, external: undefined };
  }
  const { email, name } = complaint.complainant;
  // The cap reads Redis, so it is checked before the transaction opens.
  const receipt = !(await overRecipientCap(email, INTAKE_RECEIPT_EMAIL_TYPE));
  return {
    ownerId: await resolvePublicIntakeUserId(),
    external: { email, name, receipt },
  };
}

/**
 * A complaint staff took by phone or email, filed as the case the complainant
 * would have filed: same reference, receipt, clocks and scope. A retry with the
 * same intake key answers with the case it made.
 */
export async function recordStaffComplaint(
  complaint: StaffComplaint,
  staffUserId: string,
): Promise<RecordedComplaint | null> {
  const owner = await complaintOwner(complaint);
  if (!owner) return null;
  const { external } = owner;
  const recordedBy = {
    userId: staffUserId,
    clientIntakeId: complaint.clientIntakeId,
  };
  try {
    return await prisma.$transaction(async (tx) => {
      const supportCase = await createGrievanceCaseTx(tx, {
        category: complaint.category,
        ownerId: owner.ownerId,
        title:
          complaint.category === "GRIEVANCE"
            ? `[Grievance] ${complaint.subject}`
            : complaint.subject,
        description: external
          ? `Taken by ${complaint.channel.toLowerCase()} from ${external.name} <${external.email}>\n\n${complaint.description}`
          : complaint.description,
        message: {
          authorUserId: null,
          body: complaint.description,
          metadata: {
            origin: "staff-recorded",
            channel: complaint.channel,
            recordedById: staffUserId,
            ...(external ? { email: external.email, name: external.name } : {}),
          },
        },
        external,
        recordedBy,
      });
      if (external?.receipt)
        await stageExternalIntakeReceiptTx(tx, {
          caseId: supportCase.id,
          reference: supportCase.referenceNumber,
          to: external.email,
        });
      return {
        id: supportCase.id,
        referenceNumber: supportCase.referenceNumber,
        replayed: false,
      };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const earlier = await prisma.supportCase.findUnique({
      where: {
        submitterUserId_clientIntakeId: {
          submitterUserId: owner.ownerId,
          clientIntakeId: complaint.clientIntakeId,
        },
      },
      select: { id: true, referenceNumber: true },
    });
    if (!earlier) throw error;
    return { ...earlier, replayed: true };
  }
}
