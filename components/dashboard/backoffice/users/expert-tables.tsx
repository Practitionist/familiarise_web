import type { CollaboratorStatus } from "@prisma/client";

import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type {
  User360Collaboration,
  User360ExpertPayout,
  User360Verification,
} from "@/lib/backoffice/user-360-schemas";
import { payoutStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

// Cases must be `ProfileVerificationStatus` values (a test pins them to the
// schema): an uncovered status would fall to "Not Submitted", a false claim.
const getVerificationStatusBadge = (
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
      return { label: "Not Submitted", tone: "neutral" };
  }
};

const COLLABORATION_STATUS: Record<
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

export const PAYOUT_COLUMNS: ResponsiveColumn<User360ExpertPayout>[] = [
  {
    key: "amount",
    header: "Payout",
    primary: true,
    cell: (p) => formatCurrencyAmount(p.amountPaise, p.currency),
  },
  {
    key: "status",
    header: "Status",
    cell: (p) => <StatusBadge {...payoutStatusBadge(p.status)} />,
  },
  {
    key: "created",
    header: "Created",
    cell: (p) => <OperatorTime value={p.createdAt} />,
  },
  {
    key: "paid",
    header: "Sent",
    cell: (p) => <OperatorTime value={p.processedAt} fallback="Not yet" />,
  },
];

export const VERIFICATION_COLUMNS: ResponsiveColumn<User360Verification>[] = [
  {
    key: "status",
    header: "Application",
    primary: true,
    cell: (v) => <StatusBadge {...getVerificationStatusBadge(v.status)} />,
  },
  {
    key: "docs",
    header: "Documents",
    cell: (v) => `${v.documents}`,
  },
  {
    key: "submitted",
    header: "Submitted",
    cell: (v) => <OperatorTime value={v.submittedAt} kind="date" />,
  },
  {
    key: "reviewed",
    header: "Reviewed",
    cell: (v) => (
      <OperatorTime value={v.reviewedAt} kind="date" fallback="Not yet" />
    ),
  },
];

/** Who ended a collaboration: a person, the platform, or nobody yet. */
function EndedBy({ row }: Readonly<{ row: User360Collaboration }>) {
  if (row.endedBy) return <PersonCell person={{ ...row.endedBy, id: null }} />;
  return <>{row.endedAt ? "The platform" : "—"}</>;
}

export const COLLABORATION_COLUMNS: ResponsiveColumn<User360Collaboration>[] = [
  {
    key: "plan",
    header: "Plan",
    primary: true,
    cell: (c) => (
      <span className="block min-w-0">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {c.planTitle}
        </span>
        <span className="block text-xs font-normal text-muted-foreground">
          {c.planType === "webinar" ? "Webinar" : "Class"}
          {c.organizationName ? ` · ${c.organizationName}` : ""}
        </span>
      </span>
    ),
  },
  { key: "role", header: "Role", cell: (c) => c.roleLabel },
  {
    key: "share",
    header: "Share",
    className: "tabular-nums",
    cell: (c) => `${c.sharePercent}%`,
  },
  {
    key: "status",
    header: "Status",
    cell: (c) => <StatusBadge {...COLLABORATION_STATUS[c.status]} />,
  },
  {
    key: "accepted",
    header: "Accepted",
    cell: (c) => <OperatorTime value={c.acceptedAt} kind="date" />,
  },
  {
    key: "ended",
    header: "Ended",
    cell: (c) => <OperatorTime value={c.endedAt} kind="date" />,
  },
  { key: "endedBy", header: "Ended by", cell: (c) => <EndedBy row={c} /> },
];
