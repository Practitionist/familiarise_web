import type { CollaboratorStatus } from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

// Cases must be `ProfileVerificationStatus` values (a test pins them to the
// schema): an uncovered status would fall to "Not submitted", a false claim.
export const getVerificationStatusBadge = (
  status: string | null,
): { label: string; tone: Tone } => {
  switch (status) {
    case "APPROVED":
      return { label: "Verified", tone: "success" };
    case "PENDING":
      return { label: "Pending", tone: "caution" };
    case "NEEDS_INFO":
      return { label: "Needs info", tone: "warning" };
    case "SUPERSEDED":
      return { label: "Superseded", tone: "neutral" };
    case "REJECTED":
      return { label: "Rejected", tone: "critical" };
    default:
      return { label: "Not submitted", tone: "neutral" };
  }
};

export const COLLABORATION_STATUS: Record<
  CollaboratorStatus,
  { label: string; tone: Tone }
> = {
  PENDING: { label: "Invited", tone: "info" },
  ACCEPTED: { label: "On the team", tone: "success" },
  DECLINED: { label: "Declined", tone: "neutral" },
  EXPIRED: { label: "Expired", tone: "neutral" },
  WITHDRAWN: { label: "Left", tone: "neutral" },
  REMOVED: { label: "Removed", tone: "caution" },
};
