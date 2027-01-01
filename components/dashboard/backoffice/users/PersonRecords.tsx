"use client";

/**
 * One person's cases, bookings, payments and the reports against them: the
 * newest ten of each, with a link to the full list.
 */
import type { AppointmentsType } from "@prisma/client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";

import {
  AccountActionDialog,
  type AccountAction,
} from "@/components/dashboard/backoffice/AccountActionDialog";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { PanelLink } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { usePaymentView } from "@/hooks/usePaymentView";
import { bookingHref } from "@/lib/backoffice/booking-href";
import {
  forCase,
  paymentViewHeaders,
} from "@/lib/backoffice/payment-view-request";
import {
  moderationActionBody,
  unbanBody,
} from "@/lib/backoffice/people-door-bodies";
import type { User360Report } from "@/lib/backoffice/user-360-schemas";
import {
  caseStatus,
  moderationReportStatus,
} from "@/lib/labels/backoffice-labels";
import { paymentGatewayLabel } from "@/lib/labels/money-labels";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import { postDoor } from "./post-door";
import {
  bookingsListHref,
  casesListHref,
  paymentsListHref,
  reportsListHref,
  type User360Person,
} from "./user-360-links";
import { user360SectionKey, useUser360Section } from "./useUser360Section";

const BOOKING_KIND: Record<AppointmentsType, string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
  EXTRA_SESSION: "Extra session",
};

const nothing = (words: string) => (
  <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">{words}</p>
);

const seeAll = (href: string | null, label: string): ReactNode =>
  href ? <PanelLink href={href}>{label}</PanelLink> : undefined;

interface PanelProps {
  userId: string;
  person: User360Person;
}

export function CasesPanel({ userId, person }: Readonly<PanelProps>) {
  const { basePath, can } = useBackofficeCapability();
  const cases = useUser360Section(userId, "cases");
  const canOpen = can("tickets.manage");
  const rows = cases.data?.rows ?? [];
  return (
    <ListPanel
      title="Cases"
      action={seeAll(
        canOpen ? casesListHref(basePath, person) : null,
        "All cases",
      )}
      loading={cases.isPending}
      failed={cases.isError}
      onRetry={() => void cases.refetch()}
      isEmpty={rows.length === 0}
      empty={nothing("No cases.")}
    >
      {rows.map((c) => (
        <ListRow
          key={c.id}
          href={canOpen ? `${basePath}/support/c_${c.id}` : undefined}
          title={c.title}
          detail={
            <>
              {c.referenceNumber ?? c.id} · opened{" "}
              <OperatorTime value={c.createdAt} />
            </>
          }
          meta={<StatusBadge {...caseStatus(c.status)} />}
        />
      ))}
    </ListPanel>
  );
}

export function BookingsPanel({ userId, person }: Readonly<PanelProps>) {
  const { basePath, can } = useBackofficeCapability();
  const bookings = useUser360Section(userId, "bookings");
  const canOpen = can("appointments.manage");
  const rows = bookings.data?.rows ?? [];
  return (
    <ListPanel
      title="Bookings"
      action={seeAll(
        canOpen ? bookingsListHref(basePath, person) : null,
        "All bookings",
      )}
      loading={bookings.isPending}
      failed={bookings.isError}
      onRetry={() => void bookings.refetch()}
      isEmpty={rows.length === 0}
      empty={nothing("No bookings.")}
    >
      {rows.map((b) => (
        <ListRow
          key={b.id}
          href={canOpen ? bookingHref(basePath, b.appointmentId) : undefined}
          title={b.title}
          detail={
            <>
              {BOOKING_KIND[b.type]}, as {humanizeEnum(b.role).toLowerCase()} ·{" "}
              <OperatorTime value={b.sessionAt} fallback="No session" />
              {b.amountPaise !== null && b.currency
                ? ` · ${formatCurrencyAmount(b.amountPaise, b.currency)}`
                : ""}
            </>
          }
          meta={<StatusBadge label={humanizeEnum(b.status)} />}
        />
      ))}
    </ListPanel>
  );
}

export function PaymentsPanel({ userId, person }: Readonly<PanelProps>) {
  const { basePath, can } = useBackofficeCapability();
  const view = usePaymentView();
  const payments = useUser360Section(userId, "payments", {
    headers: paymentViewHeaders(view),
  });
  const canOpen = can("payments.read");
  const rows = payments.data?.rows ?? [];
  return (
    <ListPanel
      title="Payments"
      action={seeAll(
        canOpen
          ? forCase(paymentsListHref(basePath, person), view.caseId)
          : null,
        "All payments",
      )}
      loading={payments.isPending}
      failed={payments.isError}
      onRetry={() => void payments.refetch()}
      isEmpty={rows.length === 0}
      empty={nothing("No payments.")}
    >
      {rows.map((p) => (
        <ListRow
          key={p.id}
          href={
            canOpen
              ? forCase(`${basePath}/payments/${p.id}`, view.caseId)
              : undefined
          }
          title={formatCurrencyAmount(p.amountPaise, SETTLEMENT_CURRENCY)}
          detail={
            <>
              <OperatorTime value={p.createdAt} /> · {paymentGatewayLabel(p)}
            </>
          }
          meta={<StatusBadge {...paymentStatusBadge(p.paymentStatus)} />}
        />
      ))}
    </ListPanel>
  );
}

/** An open report can suspend or ban the account; a report that banned it can lift the ban. */
function ReportActions({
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
      <Button
        variant="outline"
        className="min-h-10"
        onClick={() => onAct(report)}
      >
        Suspend or ban
      </Button>
    );
  }
  if (banned && report.status === "ACTION_TAKEN") {
    return (
      <ConfirmDialog
        trigger={
          <Button variant="outline" className="min-h-10">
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

/**
 * The reports against the person. Suspending and banning go through a report,
 * with a written reason kept on it.
 */
export function ReportsPanel({
  userId,
  person,
  name,
  banned,
}: Readonly<PanelProps & { name: string; banned: boolean }>) {
  const { basePath, can } = useBackofficeCapability();
  const router = useRouter();
  const queryClient = useQueryClient();
  const reports = useUser360Section(userId, "reports");
  const [actFor, setActFor] = useState<User360Report | null>(null);
  const canModerate = can("users.moderate");
  const canOpen = can("moderation.manage");
  const rows = reports.data?.rows ?? [];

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
      <ListPanel
        title="Reports about them"
        action={seeAll(
          canOpen ? reportsListHref(basePath, person) : null,
          "All reports",
        )}
        loading={reports.isPending}
        failed={reports.isError}
        onRetry={() => void reports.refetch()}
        isEmpty={rows.length === 0}
        empty={nothing("Nobody has reported this person.")}
      >
        {rows.map((r) => (
          <ListRow
            key={r.id}
            href={
              canOpen ? `${basePath}/moderation/reports/${r.id}` : undefined
            }
            title={`${humanizeEnum(r.type)} · ${reportReasonLabel(r.reason)}`}
            detail={
              <>
                Filed <OperatorTime value={r.createdAt} />
              </>
            }
            meta={<StatusBadge {...moderationReportStatus(r.status)} />}
            actions={
              canModerate &&
              ((r.status === "PENDING" && !banned) ||
                (banned && r.status === "ACTION_TAKEN")) ? (
                <ReportActions
                  report={r}
                  banned={banned}
                  name={name}
                  onAct={setActFor}
                  onLifted={refresh}
                />
              ) : undefined
            }
          />
        ))}
      </ListPanel>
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
