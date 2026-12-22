"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import {
  AccountActionDialog,
  type AccountAction,
} from "@/components/dashboard/backoffice/AccountActionDialog";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import {
  moderationActionBody,
  unbanBody,
} from "@/lib/backoffice/people-door-bodies";
import type { User360Report } from "@/lib/backoffice/user-360-schemas";
import { moderationReportStatus } from "@/lib/labels/backoffice-labels";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

import { postDoor } from "./post-door";
import { SectionTable } from "./SectionTable";
import { reportsListHref, type User360Person } from "./user-360-links";
import { user360SectionKey, useUser360Section } from "./useUser360Section";

const COLUMNS: ResponsiveColumn<User360Report>[] = [
  {
    key: "reason",
    header: "Report",
    primary: true,
    cell: (r) => `${humanizeEnum(r.type)} · ${reportReasonLabel(r.reason)}`,
  },
  {
    key: "status",
    header: "Status",
    cell: (r) => <StatusBadge {...moderationReportStatus(r.status)} />,
  },
  {
    key: "when",
    header: "Filed",
    cell: (r) => <OperatorTime value={r.createdAt} />,
  },
];

/** An open report can suspend or ban the account; a report that banned it can lift the ban. */
function ReportRowActions({
  report,
  banned,
  name,
  onAct,
  onLifted,
}: Readonly<{
  report: User360Report;
  banned: boolean;
  name: string;
  onAct: (report: User360Report) => void;
  onLifted: () => void;
}>) {
  if (report.status === "PENDING" && !banned) {
    return (
      <Button size="sm" variant="outline" onClick={() => onAct(report)}>
        Suspend or ban
      </Button>
    );
  }
  if (banned && report.status === "ACTION_TAKEN") {
    return (
      <ConfirmDialog
        trigger={
          <Button size="sm" variant="outline">
            Lift ban
          </Button>
        }
        title={`Lift the ban on ${name}?`}
        description="The account can sign in and use chat again."
        confirmLabel="Lift ban"
        requireReason={{}}
        onConfirm={async ({ reason }) => {
          await postDoor(
            `/api/staff/moderation/reports/${report.id}/unban`,
            unbanBody({ reason: reason ?? "" }),
          );
          onLifted();
        }}
      />
    );
  }
  return null;
}

/** The table's renderer for a report's account actions. */
function reportRowActions(input: {
  banned: boolean;
  name: string;
  onAct: (report: User360Report) => void;
  onLifted: () => void;
}) {
  return (r: User360Report) => (
    <ReportRowActions
      report={r}
      banned={input.banned}
      name={input.name}
      onAct={input.onAct}
      onLifted={input.onLifted}
    />
  );
}

/**
 * The ten most recent reports against the person. Suspending and banning go
 * through a report, with a written reason kept on it.
 */
export function UserReportsTab({
  userId,
  person,
  name,
  banned,
}: Readonly<{
  userId: string;
  person: User360Person;
  /** How the dialogs name the account. */
  name: string;
  banned: boolean;
}>) {
  const { basePath, can } = useBackofficeCapability();
  const router = useRouter();
  const queryClient = useQueryClient();
  const reports = useUser360Section(userId, "reports");
  const [actFor, setActFor] = useState<User360Report | null>(null);
  const canModerate = can("users.moderate");
  const canOpenReports = can("moderation.manage");
  const listHref = reportsListHref(basePath, person);

  // The account's state is in the page header, which the server reads.
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: user360SectionKey(userId, "reports"),
    });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
    router.refresh();
  };

  const act = async (
    action: AccountAction,
    reason: string,
    confirm: string,
  ) => {
    if (!actFor) return;
    await postDoor(
      `/api/staff/moderation/reports/${actFor.id}/action`,
      moderationActionBody(
        action.kind === "BAN"
          ? { actionType: "USER_BANNED", reason, confirm }
          : {
              actionType: "USER_SUSPENDED",
              reason,
              suspensionDays: action.days,
              confirm,
            },
      ),
    );
    refresh();
  };

  return (
    <>
      <SectionTable<User360Report>
        columns={COLUMNS}
        rows={reports.data?.rows ?? []}
        getRowId={(r) => r.id}
        getRowHref={
          canOpenReports
            ? (r) => `${basePath}/moderation/reports/${r.id}`
            : undefined
        }
        rowActions={
          canModerate
            ? reportRowActions({
                banned,
                name,
                onAct: setActFor,
                onLifted: refresh,
              })
            : undefined
        }
        isLoading={reports.isPending}
        isError={reports.isError}
        onRetry={() => void reports.refetch()}
        emptyTitle="Nobody has reported this person"
        seeAll={
          canOpenReports && listHref
            ? { label: "See all in Moderation", href: listHref }
            : null
        }
      />
      <AccountActionDialog
        open={actFor !== null}
        onOpenChange={(open) => !open && setActFor(null)}
        userId={userId}
        accountName={name}
        canBan={canModerate}
        onConfirm={act}
      />
    </>
  );
}
