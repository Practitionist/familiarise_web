"use client";

/** Billing › Invoices: what is owed now, and every invoice, one page at a time. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Facts, Note, Refreshing } from "@/components/dashboard/form/parts";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";
import {
  fetchInvoices,
  invoicesKey,
  type BillingSummary,
  type OrgInvoice,
} from "./billing-api";
import {
  counted,
  daysLate,
  invoiceCovers,
  invoiceStatusBadge,
  isPayable,
  lateText,
  shortDate,
  yearLabel,
} from "./billing-words";
import { usePayInvoice } from "./usePayInvoice";
import { ZonedDay } from "./ZonedDay";

const STATES = [
  { value: "any", label: "Any status" },
  { value: "unpaid", label: "To pay" },
  { value: "paid", label: "Paid" },
  { value: "draft", label: "Draft" },
  { value: "ended", label: "Cancelled or refunded" },
];

/** Why the Pay button is off. A suspended organisation can still pay what it owes. */
export function payBlockedReason(status: string | undefined): string | null {
  if (status === "PENDING_VERIFICATION") {
    return "Paying opens once we’ve checked your organisation.";
  }
  return null;
}

function InvoiceDetailLine({ inv }: Readonly<{ inv: OrgInvoice }>) {
  const covers = invoiceCovers(inv);
  let when: React.ReactNode;
  if (inv.status === "DRAFT") when = "not sent yet";
  else if (isPayable(inv.status)) when = `due ${shortDate(inv.dueDate)}`;
  else if (inv.paidAt) {
    when = (
      <>
        {inv.settledByCreditNote ? "settled" : "paid"}{" "}
        <ZonedDay at={inv.paidAt} />
      </>
    );
  } else if (inv.issuedAt) when = `sent ${shortDate(inv.issuedAt)}`;
  return (
    <>
      {covers ?? "Invoice"}
      {when && <> · {when}</>}
    </>
  );
}

function Owed({
  orgId,
  summary,
  canPay,
  orgStatus,
}: Readonly<{
  orgId: string;
  summary: BillingSummary;
  canPay: boolean;
  orgStatus?: string;
}>) {
  const pay = usePayInvoice(orgId);
  const next = summary.nextToPay;
  if (!next) return null;
  const late = daysLate(next.dueDate);
  const blocked = payBlockedReason(orgStatus);
  return (
    <Note
      action={
        canPay && (
          <Button
            className="min-h-10"
            disabled={pay.isPending || blocked !== null}
            onClick={() => pay.mutate(next.id)}
          >
            {pay.isPending ? "Opening…" : `Pay ${rupees(next.amountPaise)}`}
          </Button>
        )
      }
    >
      <strong className="font-semibold">
        {late > 0
          ? `Invoice ${next.invoiceNumber} is ${lateText(late)}.`
          : `Invoice ${next.invoiceNumber} is due on ${shortDate(next.dueDate)}.`}
      </strong>{" "}
      {blocked ??
        (late > 0
          ? `It was due on ${shortDate(next.dueDate)}.`
          : "You can pay it early.")}
    </Note>
  );
}

export function InvoicesPanel({
  orgId,
  summary,
  canPay,
  orgStatus,
}: Readonly<{
  orgId: string;
  summary: BillingSummary;
  canPay: boolean;
  orgStatus?: string;
}>) {
  const list = useListParams({ filterKeys: ["state", "year"] });
  const { state, year } = list.filters;
  const filters = { page: list.page, state, year };
  const invoices = useQuery({
    queryKey: [...invoicesKey(orgId), filters],
    queryFn: () => fetchInvoices(orgId, filters),
    placeholderData: keepPreviousData,
  });
  const rows = invoices.data?.data ?? [];
  const meta = invoices.data?.meta;
  const filtered = state !== null || year !== null;
  const invoiced = summary.fundingSource === "INVOICE";
  const problem = summary.invoiceAddressProblem;
  const billedAlways = invoiced || summary.fundingSource === "LICENSE";
  // The list holds one page, newest first: an older held draft is asked for directly.
  const drafts = useQuery({
    queryKey: [...invoicesKey(orgId), "held-drafts"],
    queryFn: () =>
      fetchInvoices(orgId, { page: 1, state: "draft", year: null }),
    enabled: problem !== null && !billedAlways && canPay,
  });
  const held =
    problem !== null &&
    (billedAlways ||
      rows.some((inv) => inv.status === "DRAFT") ||
      (drafts.data?.data.length ?? 0) > 0);

  const body = () => {
    if (invoices.isError && !invoices.data) {
      return (
        <ErrorState
          title="We couldn’t load your invoices"
          description="They’re safe. Check your connection and try again."
          onRetry={() => void invoices.refetch()}
        />
      );
    }
    if (rows.length === 0 && filtered) return <NoResults />;
    if (rows.length === 0) {
      return (
        <EmptyState
          className="px-5"
          title={invoiced ? "Nothing to pay yet" : "No invoices yet"}
          description={
            invoiced
              ? "Your first invoice shows here at the start of the month after someone books."
              : "You don’t pay for bookings by invoice. If we send you one, it shows here."
          }
        />
      );
    }
    return (
      <PanelRows>
        {rows.map((inv) => (
          <LinkRow
            key={inv.id}
            href={`/dashboard/organization/${orgId}/billing/invoices/${inv.id}`}
            title={invoiceNumberText(inv.invoiceNumber)}
            detail={<InvoiceDetailLine inv={inv} />}
          >
            <span className="flex items-center justify-between gap-3 sm:justify-end">
              <span className="text-sm font-semibold tabular-nums">
                {rupees(
                  isPayable(inv.status) ? inv.outstandingPaise : inv.totalPaise,
                )}
              </span>
              <StatusBadge {...invoiceStatusBadge(inv)} size="sm" />
            </span>
          </LinkRow>
        ))}
      </PanelRows>
    );
  };

  return (
    <>
      <Owed
        orgId={orgId}
        summary={summary}
        canPay={canPay}
        orgStatus={orgStatus}
      />
      {held && (
        <Note
          action={
            canPay && (
              <Button
                asChild
                variant="outline"
                className="min-h-10 bg-background"
              >
                <Link href={`/dashboard/organization/${orgId}/settings/tax`}>
                  Add the address
                </Link>
              </Button>
            )
          }
        >
          <strong className="font-semibold">
            We can’t send your invoices yet.
          </strong>{" "}
          {problem}
        </Note>
      )}
      {(invoiced || summary.outstanding.invoiceCount > 0) && (
        <Facts
          items={[
            {
              label: "To pay now",
              value: rupees(summary.outstanding.amount),
              hint: counted(summary.outstanding.invoiceCount, "invoice"),
            },
            {
              label: "Not invoiced yet",
              value: rupees(summary.pendingCharges?.amount ?? 0),
              hint: counted(
                summary.pendingCharges?.paymentCount ?? 0,
                "booking",
              ),
            },
            ...(invoiced
              ? [
                  {
                    label: "Your limit",
                    value:
                      summary.creditLimitPaise === null
                        ? "No limit"
                        : rupees(summary.creditLimitPaise),
                    hint: `${rupees(summary.creditUsedPaise ?? 0)} used`,
                  },
                ]
              : []),
          ]}
        />
      )}
      {!meta && !invoices.isError ? (
        <PanelRowsSkeleton rows={4} />
      ) : (
        <Panel title="Invoices" count={meta?.total}>
          {(filtered || (meta?.total ?? 0) > 0) && (
            <FilterBar
              className="border-b border-border px-4 py-3 sm:px-5"
              selects={[
                {
                  key: "state",
                  label: "Status",
                  value: state ?? "any",
                  onChange: (v) =>
                    list.setFilter("state", v === "any" ? null : v),
                  // A draft is only ever listed for a role that manages billing.
                  options: STATES.filter((s) => canPay || s.value !== "draft"),
                },
                {
                  key: "year",
                  label: "Financial year",
                  value: year ?? "any",
                  onChange: (v) =>
                    list.setFilter("year", v === "any" ? null : v),
                  options: [
                    { value: "any", label: "All years" },
                    ...(meta?.years ?? []).map((y) => ({
                      value: String(y),
                      label: yearLabel(y),
                    })),
                  ],
                },
              ]}
            />
          )}
          <Refreshing when={invoices.isPlaceholderData}>{body()}</Refreshing>
          {meta && meta.total > meta.perPage && (
            <TablePagination
              className="border-t border-border px-4 py-3 sm:px-5"
              page={meta.page}
              pageSize={meta.perPage}
              total={meta.total}
              onPageChange={list.setPage}
            />
          )}
        </Panel>
      )}
    </>
  );
}
