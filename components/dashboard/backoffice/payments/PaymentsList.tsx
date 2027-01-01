"use client";

import { PaymentStatus } from "@prisma/client";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  DayFilter,
  Figures,
  ListTools,
  When,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { usePaymentView } from "@/hooks/usePaymentView";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  PAYMENT_TYPES,
  paymentListPageSchema,
  type PaymentListItem,
  type PaymentType,
  type RefundedMarker,
} from "@/lib/backoffice/money-list-schemas";
import { PAYMENT_WORDS } from "@/lib/backoffice/money-words";
import {
  forCase,
  paymentViewHeaders,
} from "@/lib/backoffice/payment-view-request";
import { formatPerson } from "@/lib/backoffice/person";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const PAYMENTS_ENDPOINT = "/api/admin/payments";
const ALL = "all";
const FILTER_KEYS = ["status", "type"] as const;

const statusParam = z.nativeEnum(PaymentStatus).nullable().catch(null);
const typeParam = z.enum(PAYMENT_TYPES).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All payments" },
  ...(["SUCCEEDED", "PENDING", "FAILED", "EXPIRED"] as const).map((status) => ({
    value: status,
    label: PAYMENT_WORDS[status].label,
  })),
];

const TYPE_LABEL: Record<PaymentType, string> = {
  one_off: "One-off",
  mentorship: "Mentorships",
  org_funded: "Paid by an organisation",
};
const TYPE_OPTIONS = [
  { value: ALL, label: "Anything" },
  ...PAYMENT_TYPES.map((type) => ({ value: type, label: TYPE_LABEL[type] })),
];

const REFUNDED_LABEL: Record<RefundedMarker, string> = {
  PART: "Part refunded",
  FULL: "Refunded",
};

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next payment" },
  { keys: "k", does: "Previous payment" },
  { keys: "Enter", does: "Open the payment" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function paymentRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusParam.parse(list.filters.status ?? null);
  const type = typeParam.parse(list.filters.type ?? null);
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (type) params.set("type", type);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

const allOrNull = (value: string) => (value === ALL ? null : value);

/** What the payment was for: its booking, else the digital product sold. */
function boughtLine({ booking, productTitle }: PaymentListItem): string {
  if (booking) return `${SESSION_TYPE_LABEL[booking.type]}: ${booking.title}`;
  return productTitle ? `Digital product: ${productTitle}` : "No booking";
}

function PaymentStates({ payment }: Readonly<{ payment: PaymentListItem }>) {
  return (
    <>
      {payment.disputed && <StatusBadge label="Disputed" tone="critical" />}
      {payment.isMockPayment && <StatusBadge label="Test" tone="neutral" />}
      <StatusBadge
        {...(payment.refunded
          ? {
              label: REFUNDED_LABEL[payment.refunded],
              tone: "neutral" as const,
            }
          : PAYMENT_WORDS[payment.paymentStatus])}
      />
    </>
  );
}

/** Every payment, newest first; each row opens the payment's own page. */
export function PaymentsList() {
  const { basePath } = useBackofficeCapability();
  const view = usePaymentView();
  const paymentHref = (payment: PaymentListItem) =>
    forCase(`${basePath}/payments/${payment.id}`, view.caseId);
  const payments = useMoneyList({
    endpoint: PAYMENTS_ENDPOINT,
    queryKey: "operator-payments",
    filterKeys: FILTER_KEYS,
    schema: paymentListPageSchema,
    failure: "Failed to fetch payments",
    toRequest: paymentRequest,
    rowsOf: (page) => page.payments,
    totalOf: (page) => page.total,
    rowHref: paymentHref,
    headers: paymentViewHeaders(view),
  });
  const { list, day } = payments;
  const filtered = payments.filterParams.size > 0;

  return (
    <>
      <ListPanel
        filters={
          <ListTools
            filters={
              <FilterBar
                search={{
                  label: "Search payments",
                  placeholder: "Payment number, exact email or amount",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "status",
                    label: "Status",
                    value:
                      statusParam.parse(list.filters.status ?? null) ?? ALL,
                    options: STATUS_OPTIONS,
                    onChange: (value) =>
                      list.setFilter("status", allOrNull(value)),
                  },
                  {
                    key: "type",
                    label: "Type",
                    value: typeParam.parse(list.filters.type ?? null) ?? ALL,
                    options: TYPE_OPTIONS,
                    onChange: (value) =>
                      list.setFilter("type", allOrNull(value)),
                  },
                ]}
                canClear={filtered}
                onClear={payments.clear}
              >
                <DayFilter
                  day={day}
                  onChange={(filters) => list.setParams({ filters })}
                />
              </FilterBar>
            }
            download={
              <ExportCsvButton
                endpoint={PAYMENTS_ENDPOINT}
                filters={payments.filterParams}
              />
            }
          />
        }
        loading={payments.isLoading}
        failed={payments.isError}
        onRetry={() => void payments.refetch()}
        errorTitle="Payments could not be loaded"
        isEmpty={payments.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={payments.clear} />
          ) : (
            <EmptyState
              title="No payments yet"
              description="Payments show here as people make them."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: payments.total,
          onPageChange: list.setPage,
        }}
      >
        {payments.rows.map((payment) => (
          <ListRow
            roomy
            key={payment.id}
            href={paymentHref(payment)}
            current={payment.id === payments.currentRowId}
            lead={<When at={payment.createdAt} />}
            title={formatPerson(payment.buyer).primary}
            detail={
              <>
                <span className="block">{boughtLine(payment)}</span>
                {/* A payment the gateway never captured has only its order number. */}
                <span className="block font-mono text-xs">
                  {payment.gatewayPaymentId ?? payment.paymentIntent}
                </span>
              </>
            }
            meta={
              <Figures
                amount={formatCurrencyAmountDroppingZeroFraction(
                  payment.amountPaise,
                  payment.currency,
                )}
              >
                <PaymentStates payment={payment} />
              </Figures>
            }
          />
        ))}
      </ListPanel>
      <ShortcutsSheet
        open={payments.helpOpen}
        onOpenChange={payments.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </>
  );
}
