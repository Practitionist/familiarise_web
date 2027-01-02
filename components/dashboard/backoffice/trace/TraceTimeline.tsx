"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useCaseLink } from "@/hooks/usePaymentView";
import { bookingHref } from "@/lib/backoffice/booking-href";
import type {
  EntityTrace,
  TraceKind,
  TraceRow,
  TraceSource,
  TraceSourceReport,
} from "@/lib/backoffice/entity-trace-types";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

const SOURCE_LABEL: Record<TraceSource, string> = {
  payment: "Payment",
  leg: "Payment leg",
  ledger: "Ledger",
  earnings: "Earnings",
  hold: "Earnings hold",
  payout: "Payout",
  invoice: "Invoice",
  refund: "Refund",
  creditNote: "Credit note",
  dispute: "Dispute",
  booking: "Booking",
  support: "Support",
  opsAction: "Console action",
  systemEvent: "System event",
};

export const TRACE_KIND_LABEL: Record<TraceKind, string> = {
  payment: "Payment",
  appointment: "Booking",
  user: "User",
};

const LINK = "text-xs underline-offset-4 hover:underline";

export function TraceEmpty({ children }: Readonly<{ children: ReactNode }>) {
  return <p className="py-6 text-sm text-muted-foreground">{children}</p>;
}

function ExternalLink({
  href,
  children,
}: Readonly<{ href: string; children: ReactNode }>) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline-offset-4 hover:underline"
    >
      {children}
    </a>
  );
}

/** "Ledger", "Ledger and Refund", "Ledger, Refund and Payout". */
function listed(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What the timeline may be missing, in one line each: a source whose read
 * failed, and a source with more rows than the trace shows. Null when every
 * source was read whole.
 */
export function sourceWarnings(sources: TraceSourceReport[]): string[] {
  const failed = sources
    .filter((s) => s.failed)
    .map((s) => SOURCE_LABEL[s.source]);
  const cut = sources
    .filter((s) => s.truncated && !s.failed)
    .map((s) => SOURCE_LABEL[s.source]);
  return [
    ...(failed.length > 0
      ? [`${listed(failed)} could not be read. Results may be incomplete.`]
      : []),
    ...(cut.length > 0
      ? [
          `${listed(cut)} ${cut.length === 1 ? "has" : "have"} more rows than are shown. The oldest are left out.`,
        ]
      : []),
  ];
}

function SourceWarning({
  sources,
}: Readonly<{ sources: TraceSourceReport[] }>) {
  const warnings = sourceWarnings(sources);
  if (warnings.length === 0) return null;
  return (
    <div role="alert" className="space-y-1 text-sm text-destructive">
      {warnings.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
    </div>
  );
}

/** A row's own links: its error search, and the audit log for a console action. */
function RowLinks({ row }: Readonly<{ row: TraceRow }>) {
  const { basePath } = useBackofficeCapability();
  return (
    <span className="flex flex-wrap items-center gap-2">
      <CopyId value={row.entityId} />
      {row.sentryHref && (
        <ExternalLink href={row.sentryHref}>Sentry</ExternalLink>
      )}
      {row.source === "opsAction" && (
        <Link
          href={`${basePath}/money/audit?targetId=${encodeURIComponent(row.entityId)}`}
          className="underline-offset-4 hover:underline"
        >
          Audit
        </Link>
      )}
    </span>
  );
}

// Four stacked columns, and a Detail that wraps long ids, so the table fits its card.
const TIMELINE_COLUMNS: ResponsiveColumn<TraceRow>[] = [
  {
    key: "when",
    header: "When",
    primary: true,
    className: "w-44 align-top",
    cell: (r) => (
      <span className="text-xs sm:text-sm">
        <OperatorTime value={r.at} />
      </span>
    ),
  },
  {
    key: "status",
    header: "What happened",
    className: "align-top",
    cell: (r) => (
      <div className="min-w-0">
        <p className="text-sm text-foreground">{r.status}</p>
        <p className="text-xs text-muted-foreground">
          {SOURCE_LABEL[r.source]} · {r.actor ?? "System"}
        </p>
      </div>
    ),
  },
  {
    key: "amount",
    header: "Amount",
    className: "whitespace-nowrap align-top",
    cell: (r) =>
      r.amountPaise === null
        ? "—"
        : formatCurrencyAmount(r.amountPaise, r.currency ?? "INR"),
  },
  {
    key: "detail",
    header: "Detail",
    className: "max-w-md align-top",
    cell: (r) => (
      <div className="min-w-0 space-y-1 text-xs text-muted-foreground">
        {r.detail && <p className="[overflow-wrap:anywhere]">{r.detail}</p>}
        <RowLinks row={r} />
      </div>
    ),
  },
];

/** An id shown whole with its copy button, and a link to the record it names. */
function RecordId({
  id,
  href,
  open,
}: Readonly<{ id: string; href: string; open: string }>) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <CopyId value={id} />
      <Link href={href} className={LINK}>
        {open}
      </Link>
    </span>
  );
}

function PaymentIds({
  ids,
  basePath,
}: Readonly<{ ids: string[]; basePath: string }>) {
  const keepCase = useCaseLink();
  if (ids.length === 0) return <>None</>;
  return (
    <span className="flex flex-col gap-1">
      {ids.map((id) => (
        <RecordId
          key={id}
          id={id}
          href={keepCase(`${basePath}/payments/${id}`)}
          open="Open payment"
        />
      ))}
    </span>
  );
}

/** One payment's or booking's life: what it is, then every recorded event, oldest first. */
export function TraceTimeline({ trace }: Readonly<{ trace: EntityTrace }>) {
  const { basePath } = useBackofficeCapability();
  const keepCase = useCaseLink();
  const ofPayment = trace.kind === "payment";
  // A payment trace names its own payment in the first row; the rest are its side charges.
  const listedPayments = ofPayment
    ? trace.paymentIds.filter((id) => id !== trace.id)
    : trace.paymentIds;
  const booking = (id: string) => (
    <RecordId id={id} href={bookingHref(basePath, id)} open="Open booking" />
  );
  return (
    <>
      <Section title="Summary" variant="card">
        <KeyValueList
          items={[
            {
              label: TRACE_KIND_LABEL[trace.kind],
              value: ofPayment ? (
                <RecordId
                  id={trace.id}
                  href={keepCase(`${basePath}/payments/${trace.id}`)}
                  open="Open payment"
                />
              ) : (
                booking(trace.id)
              ),
            },
            ...(listedPayments.length === 0 && ofPayment
              ? []
              : [
                  {
                    label: ofPayment ? "Side charges" : "Payments",
                    value: (
                      <PaymentIds ids={listedPayments} basePath={basePath} />
                    ),
                  },
                ]),
            // A booking trace names its booking in the first row.
            ...(ofPayment
              ? [
                  {
                    label: "Booking",
                    value: trace.appointmentId
                      ? booking(trace.appointmentId)
                      : "None",
                  },
                ]
              : []),
            {
              label: "Customer",
              value: trace.customer ? (
                <Link
                  href={keepCase(`${basePath}/users/${trace.customer.id}`)}
                  className="block underline-offset-4 hover:underline"
                >
                  <PersonCell person={trace.customer} />
                </Link>
              ) : (
                "Unknown"
              ),
            },
            {
              label: "Errors",
              value: trace.sentryHref ? (
                <ExternalLink href={trace.sentryHref}>
                  Search Sentry for this id
                </ExternalLink>
              ) : (
                "—"
              ),
            },
          ]}
        />
      </Section>
      <SourceWarning sources={trace.sources} />
      <Section
        title="Timeline"
        description="Every recorded event, oldest first. A row without an actor was written by the system."
      >
        <ResponsiveTable
          columns={TIMELINE_COLUMNS}
          rows={trace.rows}
          getRowId={(r) => r.key}
          empty={<TraceEmpty>Nothing is recorded for this id.</TraceEmpty>}
        />
      </Section>
    </>
  );
}
