/**
 * POST /api/admin/users/[userId]/tax-info/verify-pan — an admin verifies or
 * rejects a consultant's PAN. Verifying attests the name the consultant stated
 * is on it, which every payout account's holder name is then checked against.
 * The request names the PAN ending, the stated name and the stamp of the PAN
 * record the admin reviewed, so a change after the page loaded is refused
 * rather than attested.
 * ADMIN, step-up, a reason and an ops log row.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { verifyPanShape } from "@/schemas/payouts";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { normalisePanHolderName } from "@/lib/payments/payouts/holder-name-match";
import { lockExpertPayoutDefault } from "@/lib/payments/payouts/payout-account-change";
import { panReviewVersion } from "@/lib/payments/payouts/review-versions";
import {
  returnAccountsToAwaitingPan,
  scoreAccountsAwaitingPan,
} from "@/lib/payments/payouts/payout-account-name-check";

const PAN_CHANGED_COPY =
  "The PAN or the name on it changed while you were reviewing it. Reload and check the new one.";

export const POST = withOpsAction(
  "payouts.manage",
  (body) =>
    body.decision === "VERIFY" ? "taxInfo.pan.verify" : "taxInfo.pan.reject",
  verifyPanShape,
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

      const stated = (name: string | null) =>
        name === null ? null : normalisePanHolderName(name);
      if (
        panReviewVersion(taxInfo) !== body.reviewedPanVersion ||
        taxInfo.panLast4 !== body.reviewedPanLast4 ||
        stated(taxInfo.panHolderName) !== stated(body.reviewedPanHolderName)
      ) {
        throw new OpsRefusal("PAN_CHANGED", PAN_CHANGED_COPY);
      }

      const verify = body.decision === "VERIFY";
      if (verify && !taxInfo.panHolderName) {
        throw new OpsRefusal(
          "PAN_NAME_MISSING",
          "This consultant has not stated the name on their PAN, so there is no name to verify yet.",
        );
      }
      // An unverified PAN already takes the no-PAN rate, so rejecting it would change nothing.
      if (!verify && !taxInfo.isPanVerified) {
        throw new OpsRefusal(
          "PAN_NOT_VERIFIED",
          "This PAN is not verified, so there is nothing to reject.",
        );
      }
      // The PAN and the name the admin reviewed must still be on file, so a later change is never verified.
      const updated = await tx.expertTaxInfo.updateMany({
        where: {
          id: taxInfo.id,
          panEncrypted: { equals: taxInfo.panEncrypted },
          panLast4: body.reviewedPanLast4,
          panHolderName: taxInfo.panHolderName,
        },
        data: { isPanVerified: verify },
      });
      if (updated.count === 0) {
        throw new OpsRefusal("PAN_CHANGED", PAN_CHANGED_COPY);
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
