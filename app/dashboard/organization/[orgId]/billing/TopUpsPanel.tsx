"use client";

/** Billing › Wallet › Payments you made: every payment into the wallet, with how it ended. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Refreshing } from "@/components/dashboard/form/parts";
import {
  Panel,
  PanelLink,
  PanelRow,
  PanelRows,
} from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import type { Tone } from "@/lib/ui/tone";
import { fetchTopUps, walletKey, type TopUp } from "./wallet-api";
import { ZonedDay } from "./ZonedDay";

/** A payment window left open this long was closed without paying. */
const LIKELY_CLOSED_MS = 30 * 60 * 1000;

export function topUpState(
  t: TopUp,
  now = Date.now(),
): { label: string; tone: Tone; note?: string } {
  if (t.captureRefundedAt) {
    return {
      label: "Sent back",
      tone: "neutral",
      note: "we returned it to your card",
    };
  }
  if (t.status === "CONFIRMED") return { label: "Added", tone: "success" };
  if (t.capturedAt) {
    return {
      label: "Being confirmed",
      tone: "caution",
      note: "the bank has it, and we’re adding it",
    };
  }
  if (t.status === "FAILED") {
    return {
      label: "Didn’t go through",
      tone: "critical",
      note: "nothing was taken",
    };
  }
  if (now - Date.parse(t.createdAt) > LIKELY_CLOSED_MS) {
    return {
      label: "Not finished",
      tone: "neutral",
      note: "it wasn’t paid",
    };
  }
  return { label: "Being confirmed", tone: "caution" };
}

export function TopUpsPanel({ orgId }: Readonly<{ orgId: string }>) {
  const [page, setPage] = useState(1);
  const topUps = useQuery({
    queryKey: [...walletKey(orgId), "top-ups", page],
    queryFn: () => fetchTopUps(orgId, page),
    placeholderData: keepPreviousData,
  });
  if (topUps.isError && !topUps.data) {
    return (
      <ErrorState
        title="We couldn’t load your payments"
        description="They’re safe. Check your connection and try again."
        onRetry={() => void topUps.refetch()}
      />
    );
  }
  if (!topUps.data) return <PanelRowsSkeleton />;
  const { data, meta } = topUps.data;
  return (
    <Panel
      title="Payments you made"
      count={meta.total}
      action={
        <PanelLink href={`/dashboard/organization/${orgId}/billing?tab=wallet`}>
          Back to the wallet
        </PanelLink>
      }
    >
      {data.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No payments yet"
          description="Each time someone adds money, it shows here with how it ended."
        />
      ) : (
        <Refreshing when={topUps.isPlaceholderData}>
          <PanelRows>
            {data.map((t) => {
              const state = topUpState(t);
              return (
                <PanelRow
                  key={t.id}
                  title={rupees(t.amountPaise)}
                  detail={
                    <>
                      <ZonedDay at={t.createdAt} withTime />
                      {state.note && ` · ${state.note}`}
                    </>
                  }
                  status={
                    <StatusBadge
                      label={state.label}
                      tone={state.tone}
                      size="sm"
                    />
                  }
                />
              );
            })}
          </PanelRows>
        </Refreshing>
      )}
      {meta.total > meta.perPage && (
        <TablePagination
          className="border-t border-border px-4 py-3 sm:px-5"
          page={meta.page}
          pageSize={meta.perPage}
          total={meta.total}
          onPageChange={setPage}
        />
      )}
    </Panel>
  );
}
