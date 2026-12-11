import Link from "next/link";

import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  ROW_ACTIONS,
  actionsFor,
  type MemberRow,
  type RowAction,
} from "./team-row-actions";

const COUNT_LINK =
  "tabular-nums underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface TeamColumnsInput {
  basePath: string;
  viewerId: string;
  /** The India day the action counts start from, as the audit log's `since`. */
  actionsSince: string;
  /** Set for a viewer who may act on a member; adds the actions column. */
  onAction?: (action: RowAction, row: MemberRow) => void;
}

/**
 * The inbox has no assignee filter: the viewer's own count opens Mine, which
 * lists exactly those cases, and anyone else's opens All.
 */
export function openCasesHref(
  basePath: string,
  row: MemberRow,
  viewerId: string,
): string {
  return `${basePath}/support?view=${row.id === viewerId ? "mine" : "all"}`;
}

/** The audit log filtered to one operator from the day the count starts. */
export function recentActionsHref(
  basePath: string,
  row: MemberRow,
  actionsSince: string,
): string {
  const params = new URLSearchParams({
    actorUserId: row.id,
    since: actionsSince,
  });
  return `${basePath}/money/audit?${params}`;
}

function MemberCell({
  row,
  viewerId,
}: Readonly<{ row: MemberRow; viewerId: string }>) {
  return (
    <div className="min-w-0">
      <PersonCell
        person={row}
        suffix={row.id === viewerId ? "(you)" : undefined}
      />
      {row.banned ? (
        <StatusBadge label="Suspended" tone="critical" variant="dot" />
      ) : null}
    </div>
  );
}

function RowActions({
  row,
  viewerId,
  onAction,
}: Readonly<{
  row: MemberRow;
  viewerId: string;
  onAction: (action: RowAction, row: MemberRow) => void;
}>) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {actionsFor(row, viewerId).map((action) => (
        <Button
          key={action}
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onAction(action, row)}
        >
          {ROW_ACTIONS[action].label}
        </Button>
      ))}
    </div>
  );
}

/** The roster's columns; the two counts link to the lists they count. */
export function teamColumns({
  basePath,
  viewerId,
  actionsSince,
  onAction,
}: TeamColumnsInput): ResponsiveColumn<MemberRow>[] {
  const columns: ResponsiveColumn<MemberRow>[] = [
    {
      key: "person",
      header: "Name",
      primary: true,
      cell: (row) => <MemberCell row={row} viewerId={viewerId} />,
    },
    { key: "role", header: "Role", cell: (row) => userRoleLabel(row.role) },
    {
      key: "twofa",
      header: "2FA",
      cell: (row) =>
        row.twoFactorEnabled ? (
          <StatusBadge label="Yes" tone="success" variant="dot" />
        ) : (
          <StatusBadge label="No" tone="caution" variant="dot" />
        ),
    },
    {
      key: "openCases",
      header: "Open cases",
      cell: (row) => (
        <Link
          href={openCasesHref(basePath, row, viewerId)}
          className={COUNT_LINK}
        >
          {row.openCases}
        </Link>
      ),
    },
    {
      key: "recentActions",
      header: "Actions, 7 days",
      cell: (row) =>
        row.recentActions === null ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <Link
            href={recentActionsHref(basePath, row, actionsSince)}
            className={COUNT_LINK}
          >
            {row.recentActions}
          </Link>
        ),
    },
    {
      key: "lastActive",
      header: "Last active",
      className: "text-sm text-muted-foreground",
      cell: (row) => <OperatorTime value={row.lastActiveAt} fallback="Never" />,
    },
  ];
  if (onAction) {
    columns.push({
      key: "actions",
      header: "",
      cell: (row) => (
        <RowActions row={row} viewerId={viewerId} onAction={onAction} />
      ),
    });
  }
  return columns;
}
