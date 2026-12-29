/**
 * Where a payout account's name check is written. The reference is the name on the expert's
 * PAN once an operator confirmed the PAN; until then every validated account waits for it.
 * Callers hold the expert's payout lock (`lockExpertPayoutDefault`) so a PAN decision and a
 * bank answer never cross.
 */

import type { PrismaLike, Tx } from "@/lib/prisma";
import { decideHolderNameCheck } from "./holder-name-match";

/** The bank's answer to one validation. */
export interface ValidationAnswer {
  valid: boolean;
  registeredName: string | null;
}

/** Any re-scoring drops an earlier administrator decision with the score it was made on. */
const NO_DECISION = {
  nameDecidedById: null,
  nameDecidedAt: null,
  nameDecisionReason: null,
  nameDocumentId: null,
} as const;

/** The expert's PAN name once the PAN is confirmed; null until then. */
export async function confirmedPanName(
  db: PrismaLike,
  expertProfileId: string,
): Promise<string | null> {
  const taxInfo = await db.expertTaxInfo.findUnique({
    where: { expertProfileId },
    select: { isPanVerified: true, panHolderName: true },
  });
  return taxInfo?.isPanVerified ? (taxInfo.panHolderName ?? null) : null;
}

/**
 * What a validation writes: a valid account is scored against the PAN name; an invalid one is not
 * checked. A matching name verifies only an account the expert proved they control by sending ₹1
 * from it (the reverse penny drop); any other waits for an administrator with its score.
 */
export function validationFields(
  panName: string | null,
  answer: ValidationAnswer,
  provenControl: boolean,
) {
  // Any answer ends the wait on a validation; a no is kept so the expert's page can say so.
  if (!answer.valid) {
    return {
      pendingValidationId: null,
      pendingValidationAt: null,
      validationFailedAt: new Date(),
      isVerified: false,
      bankRegisteredName: null,
      nameCheck: null,
      nameMatchScore: null,
      ...NO_DECISION,
    };
  }
  const decided = decideHolderNameCheck(panName, answer.registeredName);
  const nameCheck =
    decided.nameCheck === "MATCHED" && !provenControl
      ? "NEEDS_REVIEW"
      : decided.nameCheck;
  return {
    pendingValidationId: null,
    pendingValidationAt: null,
    validationFailedAt: null,
    isVerified: nameCheck === "MATCHED",
    bankRegisteredName: answer.registeredName,
    nameCheck,
    nameMatchScore: decided.nameMatchScore,
    ...NO_DECISION,
  };
}

/** The confirmed PAN name scores every account that waited for it. */
export async function scoreAccountsAwaitingPan(
  tx: Tx,
  expertProfileId: string,
  panName: string,
): Promise<number> {
  const waiting = await tx.payoutAccount.findMany({
    where: { expertProfileId, nameCheck: "AWAITING_PAN_NAME" },
    select: {
      id: true,
      bankRegisteredName: true,
      fundAccountValidationId: true,
    },
  });
  for (const account of waiting) {
    await tx.payoutAccount.updateMany({
      where: { id: account.id, nameCheck: "AWAITING_PAN_NAME" },
      data: validationFields(
        panName,
        { valid: true, registeredName: account.bankRegisteredName },
        account.fundAccountValidationId !== null,
      ),
    });
  }
  return waiting.length;
}

/** Without a confirmed PAN name nothing is paid: every name-checked account waits for it again. */
export async function returnAccountsToAwaitingPan(
  tx: Tx,
  expertProfileId: string,
): Promise<number> {
  const { count } = await tx.payoutAccount.updateMany({
    where: { expertProfileId, nameCheck: { not: null } },
    data: {
      isVerified: false,
      nameCheck: "AWAITING_PAN_NAME",
      nameMatchScore: null,
      ...NO_DECISION,
    },
  });
  return count;
}
