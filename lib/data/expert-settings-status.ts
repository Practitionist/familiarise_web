/**
 * The expert Settings front page read: verification, booking mode and payout
 * readiness as words and tones. No account, PAN or document value leaves here.
 */

import { BookingMode, ExpertVerificationStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { readPayoutRequirements } from "@/lib/data/expert-payout-setup";
import { verificationStatusBadge } from "@/lib/labels/session-labels";
import type {
  Requirement,
  RequirementCode,
} from "@/lib/payments/payouts/payout-requirements";
import type { ExpertSettingsStatus } from "@/schemas/expert-settings-status";

type State = ExpertSettingsStatus["sections"]["verification"];
type Need = ExpertSettingsStatus["needs"][number];

const VERIFICATION: Record<
  ExpertVerificationStatus,
  { tone: State["tone"]; need?: { title: string; action: string } }
> = {
  VERIFIED: { tone: "success" },
  UNDER_REVIEW: { tone: "info" },
  PENDING_VERIFICATION: {
    tone: "warning",
    need: {
      title: "Your profile is not verified yet",
      action: "Submit for verification",
    },
  },
  REJECTED: {
    tone: "critical",
    need: {
      title: "Your verification was not approved",
      action: "Fix and send again",
    },
  },
};

/** A null action is a step that waits on us, not on the expert. GSTIN is optional. */
const PAYOUT_STEP: Record<
  Exclude<RequirementCode, "GSTIN">,
  { label: string; action: string | null }
> = {
  PAYOUT_ACCOUNT: {
    label: "Bank account missing",
    action: "Add bank account",
  },
  ACCOUNT_VERIFICATION: {
    label: "Bank account not verified",
    action: "Verify account",
  },
  ACCOUNT_NAME_REVIEW: { label: "Name under review", action: null },
  ACCOUNT_NAME_MISMATCH: {
    label: "Account name not confirmed",
    action: "Fix account",
  },
  PAN: { label: "PAN missing", action: "Add PAN" },
  PAN_NAME: { label: "Name on PAN missing", action: "Add name" },
  PAN_CONFIRMATION: { label: "PAN not confirmed yet", action: null },
  TAX_ENTITY_TYPE: { label: "Tax type missing", action: "Add tax type" },
};

function payoutState(missing: Requirement[]): {
  state: State;
  need: Need | null;
} {
  const steps = missing.flatMap((r) =>
    r.code === "GSTIN" ? [] : [{ ...r, ...PAYOUT_STEP[r.code] }],
  );
  const due = steps.find((step) => step.action !== null);
  const first = due ?? steps[0];
  if (!first) {
    return { state: { label: "Ready", tone: "success" }, need: null };
  }
  return {
    state: { label: first.label, tone: due ? "warning" : "info" },
    need: due?.action
      ? {
          section: "get-paid",
          title: due.label,
          action: due.action,
          anchor: due.href.split("#")[1] ?? null,
        }
      : null,
  };
}

export async function readExpertSettingsStatus(
  expertProfileId: string,
): Promise<ExpertSettingsStatus> {
  const profile = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: expertProfileId },
    select: {
      verificationStatus: true,
      bookingMode: true,
      isAcceptingRequests: true,
    },
  });
  // Due now and due later read the same here, so the earnings count is not asked for.
  const requirements = await readPayoutRequirements(expertProfileId, {
    earningsCount: 0,
  });

  const verification = VERIFICATION[profile.verificationStatus];
  const payout = payoutState([
    ...requirements.currentlyDue,
    ...requirements.eventuallyDue,
  ]);
  const mode =
    profile.bookingMode === BookingMode.REQUEST
      ? "Review first"
      : "Instant booking";
  const rejected =
    profile.verificationStatus === ExpertVerificationStatus.REJECTED;

  const needs: Need[] = [];
  if (verification.need) {
    needs.push({
      section: "verification",
      ...verification.need,
      anchor: null,
    });
  }
  if (payout.need) needs.push(payout.need);

  return {
    sections: {
      verification: {
        label: rejected
          ? "Not approved"
          : verificationStatusBadge(profile.verificationStatus).label,
        tone: verification.tone,
      },
      booking: profile.isAcceptingRequests
        ? { label: `${mode}, open`, tone: "success" }
        : { label: `${mode}, not taking bookings`, tone: "neutral" },
      "get-paid": payout.state,
    },
    needs,
  };
}
