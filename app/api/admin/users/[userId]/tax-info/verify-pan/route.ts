/**
 * POST /api/admin/users/[userId]/tax-info/verify-pan — an admin verifies or
 * rejects a consultant's PAN. Verifying attests the name the consultant stated
 * is on it, which every payout account's holder name is then checked against.
 * ADMIN, step-up, a reason and an ops log row.
 */

import { z } from "zod";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { lockExpertPayoutDefault } from "@/lib/payments/payouts/payout-account-change";
import {
  returnAccountsToAwaitingPan,
  scoreAccountsAwaitingPan,
} from "@/lib/payments/payouts/payout-account-name-check";

export const POST = withOpsAction(
  "payouts.manage",
  (body) =>
    body.decision === "VERIFY" ? "taxInfo.pan.verify" : "taxInfo.pan.reject",
  { decision: z.enum(["VERIFY", "REJECT"]) },
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const profile = await tx.expertProfile.findUnique({
        where: { userId: params.userId },
        select: { id: true },
      });
      if (!profile) {
        throw new OpsRefusal(
          "NOT_FOUND",
          "This user is not a consultant.",
          404,
        );
      }
      await lockExpertPayoutDefault(tx, profile.id);
      const taxInfo = await tx.expertTaxInfo.findUnique({
        where: { expertProfileId: profile.id },
        select: {
          id: true,
          panEncrypted: true,
          panLast4: true,
          panHolderName: true,
          isPanVerified: true,
        },
      });
      if (!taxInfo?.panEncrypted) {
        throw new OpsRefusal("NO_PAN", "This consultant has no PAN on file.");
      }

      const verify = body.decision === "VERIFY";
      // An unverified PAN already takes the no-PAN rate, so rejecting it would change nothing.
      if (!verify && !taxInfo.isPanVerified) {
        throw new OpsRefusal(
          "PAN_NOT_VERIFIED",
          "This PAN is not verified, so there is nothing to reject.",
        );
      }
      // The PAN and the name read above must still be on file, so a concurrent change is never verified.
      const updated = await tx.expertTaxInfo.updateMany({
        where: {
          id: taxInfo.id,
          panEncrypted: { equals: taxInfo.panEncrypted },
          panHolderName: taxInfo.panHolderName,
        },
        data: { isPanVerified: verify },
      });
      if (updated.count === 0) {
        throw new OpsRefusal(
          "PAN_CHANGED",
          "The PAN or the name on it changed while you were reviewing it. Reload and check the new one.",
        );
      }
      const accounts =
        verify && taxInfo.panHolderName
          ? await scoreAccountsAwaitingPan(
              tx,
              profile.id,
              taxInfo.panHolderName,
            )
          : await returnAccountsToAwaitingPan(tx, profile.id);

      return {
        target: { kind: "ConsultantProfile", id: profile.id },
        before: {
          panLast4: taxInfo.panLast4,
          panVerified: taxInfo.isPanVerified,
          panHolderName: taxInfo.panHolderName,
        },
        after: {
          panLast4: taxInfo.panLast4,
          panVerified: verify,
          panHolderName: taxInfo.panHolderName,
          payoutAccountsRechecked: accounts,
        },
        response: {
          isPanVerified: verify,
          panHolderName: taxInfo.panHolderName,
        },
      };
    },
  },
  { stepUp: true },
);
