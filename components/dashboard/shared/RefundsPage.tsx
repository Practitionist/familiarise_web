"use client";

import { useQuery } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import {
  fetchRefundNeeds,
  REFUND_NEEDS_QUERY_KEY,
  type RefundDialogRequest,
} from "@/components/dashboard/backoffice/refunds/refund-needs";
import { RefundsList } from "@/components/dashboard/backoffice/refunds/RefundsList";
import { RefundsNeedsAction } from "@/components/dashboard/backoffice/refunds/RefundsNeedsAction";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { replaceUrl } from "@/lib/navigation/history";

const ALL_TAB = "all";
const NEEDS_ACTION_TAB = "needs-action";

/** The three ways an admin sends money back by hand, each opening the refund dialog. */
function WaysToRefund({
  onOpen,
}: Readonly<{ onOpen: (request: RefundDialogRequest) => void }>) {
  return (
    <>
      <Button variant="outline" onClick={() => onOpen({ door: "issue" })}>
        Issue refund
      </Button>
      <Button variant="outline" onClick={() => onOpen({ door: "override" })}>
        Override the refund amount
      </Button>
      <Button variant="outline" onClick={() => onOpen({ door: "credits" })}>
        Give the sessions back as credit
      </Button>
    </>
  );
}

/**
 * Refunds. A viewer who may send refunds opens on Needs action, the refunds
 * left for a person and the set the Refunds badge counts, with every refund
 * under All; a viewer who may only read sees the list alone.
 */
export function RefundsPage() {
  const { can } = useBackofficeCapability();
  const pathname = usePathname();
  const params = useSearchParams();
  const canRefund = can("refunds.manage");
  const linkedPayment = params.get("paymentId");
  // A booking's actions link here with `?door=issue&paymentId=…`.
  const [dialog, setDialog] = useState<RefundDialogRequest | null>(
    params.get("door") === "issue" && linkedPayment
      ? { door: "issue", paymentId: linkedPayment }
      : null,
  );
  // The tab's own list, so its count is the rows it shows.
  const needsCount = useQuery({
    queryKey: REFUND_NEEDS_QUERY_KEY,
    queryFn: fetchRefundNeeds,
    staleTime: 30_000,
    enabled: canRefund,
  }).data?.items.length;

  if (!canRefund) {
    return (
      <div className="space-y-6">
        <PageHeader title="Refunds" />
        <RefundsList tabQuery="" />
      </div>
    );
  }

  const tab = params.get("tab") === ALL_TAB ? ALL_TAB : NEEDS_ACTION_TAB;
  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === ALL_TAB ? `${pathname}?tab=${ALL_TAB}` : pathname);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Refunds"
        actions={<WaysToRefund onOpen={setDialog} />}
      />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          <TabsTrigger value={NEEDS_ACTION_TAB}>
            {needsCount === undefined
              ? "Needs action"
              : `Needs action (${needsCount})`}
          </TabsTrigger>
          <TabsTrigger value={ALL_TAB}>All</TabsTrigger>
        </TabsList>
        <TabsContent value={NEEDS_ACTION_TAB} className="space-y-4">
          <RefundsNeedsAction onRefund={setDialog} />
        </TabsContent>
        <TabsContent value={ALL_TAB} className="space-y-4">
          <RefundsList tabQuery={`tab=${ALL_TAB}`} />
        </TabsContent>
      </Tabs>
      <RefundDoorDialog
        key={`${dialog?.door}-${dialog?.paymentId ?? ""}-${dialog?.occurrenceId ?? ""}-${dialog?.topUpRef ?? ""}`}
        door={dialog?.door ?? null}
        presetPaymentId={dialog?.paymentId}
        presetOccurrenceId={dialog?.occurrenceId}
        presetAmountRupees={dialog?.amountRupees}
        presetTopUpRef={dialog?.topUpRef}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
