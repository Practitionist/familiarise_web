"use client";

/** Billing › Card disputes: payments a bank asked us to explain, and where each stands. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Refreshing } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const disputesSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number(),
      currency: z.string(),
      status: z.string(),
      /** Sent only to the organisation that paid. */
      reason: z.string().nullable(),
      dueAt: z.string().nullable(),
      createdAt: z.string(),
      relationship: z.enum([
        "BUYER",
        "HOST",
        "BUYER_AND_HOST",
        "WALLET_TOP_UP",
        "INVOICE",
      ]),
      invoiceNumber: z.string().nullable().default(null),
      walletHeldPaise: z.number().default(0),
      walletOwedPaise: z.number().default(0),
    }),
  ),
  pagination: z.object({ total: z.number() }),
});
type Dispute = z.output<typeof disputesSchema>["data"][number];

const PER_PAGE = 25;

const STATUS: Record<string, { label: string; tone: Tone; open?: true }> = {
  WARNING_NEEDS_RESPONSE: { label: "We’re replying", tone: "info" },
  NEEDS_RESPONSE: { label: "We’re replying", tone: "info" },
  WARNING_UNDER_REVIEW: { label: "With the bank", tone: "info" },
  UNDER_REVIEW: { label: "With the bank", tone: "info" },
  WARNING_CLOSED: { label: "Closed", tone: "neutral" },
  CLOSED: { label: "Closed", tone: "neutral" },
  WON: { label: "Settled in your favour", tone: "success" },
  LOST: { label: "Lost", tone: "critical" },
  CHARGE_REFUNDED: { label: "Money returned", tone: "neutral" },
};

const ROLE: Record<Dispute["relationship"], string> = {
  BUYER: "A member’s booking",
  HOST: "You hosted the session",
  BUYER_AND_HOST: "A member’s booking that you hosted",
  WALLET_TOP_UP: "Money you added to your wallet",
  INVOICE: "Your payment for an invoice",
};

const inr = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

function lineFor(d: Dispute): string {
  const what = d.invoiceNumber
    ? `Your payment for invoice ${d.invoiceNumber}`
    : ROLE[d.relationship];
  const parts = [what, `raised ${longDay(d.createdAt)}`];
  if (d.walletHeldPaise > 0) {
    parts.push(`${inr(d.walletHeldPaise)} of your wallet is on hold`);
  }
  if (d.walletOwedPaise > 0) {
    parts.push(`${inr(d.walletOwedPaise)} still to pay`);
  }
  if (d.reason)
    parts.push(`reason given: ${humanizeEnum(d.reason).toLowerCase()}`);
  const waits = STATUS[d.status]?.label === "We’re replying";
  if (waits && d.dueAt) parts.push(`we reply by ${longDay(d.dueAt)}`);
  return parts.join(" · ");
}

export function DisputesPanel({ orgId }: Readonly<{ orgId: string }>) {
  const [page, setPage] = useState(1);
  const disputes = useQuery({
    queryKey: ["org-disputes", orgId, page],
    queryFn: () =>
      getJson(
        orgApi(
          orgId,
          `disputes?limit=${PER_PAGE}&offset=${(page - 1) * PER_PAGE}`,
        ),
        disputesSchema,
      ),
    placeholderData: keepPreviousData,
  });
  if (disputes.isError && !disputes.data) {
    return (
      <ErrorState
        title="We couldn’t load card disputes"
        description="This doesn’t mean there are none. Check your connection and try again."
        onRetry={() => void disputes.refetch()}
      />
    );
  }
  if (!disputes.data) return <PanelRowsSkeleton />;
  const { data, pagination } = disputes.data;
  return (
    <>
      <p className="text-sm text-muted-foreground">
        When someone tells their bank a payment was wrong, the bank asks us to
        explain. We answer for you and show where it stands.
      </p>
      <Panel title="Card disputes" count={pagination.total}>
        {data.length === 0 ? (
          <EmptyState
            className="px-5"
            title="No card disputes"
            description="If a bank questions a payment, it shows here."
          />
        ) : (
          <Refreshing when={disputes.isPlaceholderData}>
            <PanelRows>
              {data.map((d) => (
                <PanelRow
                  key={d.id}
                  title={formatCurrencyAmountDroppingZeroFraction(
                    d.amountPaise,
                    d.currency,
                  )}
                  detail={lineFor(d)}
                  status={
                    <StatusBadge
                      label={STATUS[d.status]?.label ?? "Being checked"}
                      tone={STATUS[d.status]?.tone ?? "neutral"}
                      size="sm"
                    />
                  }
                />
              ))}
            </PanelRows>
          </Refreshing>
        )}
        {pagination.total > PER_PAGE && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={page}
            pageSize={PER_PAGE}
            total={pagination.total}
            onPageChange={setPage}
          />
        )}
      </Panel>
    </>
  );
}
