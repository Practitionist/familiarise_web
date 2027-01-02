"use client";

/** Billing › Purchase orders: what finance approved, and how much of each is left. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { More } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { Button } from "@/components/ui/button";
import { longDay, rupees, todayKey } from "@/lib/dashboard/org-commerce/days";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { httpsHref } from "@/schemas/url";
import { counted } from "../billing/billing-words";
import { useOrgRole } from "../useOrgRole";
import {
  deletePurchaseOrder,
  fetchPurchaseOrders,
  patchPurchaseOrder,
  PO_STATE,
  poState,
  purchaseOrdersKey,
  type PurchaseOrder,
} from "./po-api";
import { PurchaseOrderForm } from "./PurchaseOrderForm";

const STATUSES = [
  { value: "any", label: "Any status" },
  { value: "use", label: "In use" },
  { value: "spent", label: "Used up" },
  { value: "expired", label: "Out of date" },
  { value: "closed", label: "Closed" },
  { value: "cancelled", label: "Cancelled" },
];

const isUnused = (po: PurchaseOrder) =>
  po._count.contracts === 0 && po._count.invoices === 0;

function usedBy(po: PurchaseOrder): string {
  if (isUnused(po)) return "Not used yet";
  return [
    po._count.contracts > 0 && counted(po._count.contracts, "contract"),
    po._count.invoices > 0 && counted(po._count.invoices, "invoice"),
  ]
    .filter(Boolean)
    .join(", ");
}

type Dialog = { kind: "form" | "cancel" | "delete"; po: PurchaseOrder | null };

export function PurchaseOrdersPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { can, orgActive, requiresPO } = useOrgRole(orgId);
  const manages = can("purchaseOrders.manage") && orgActive;
  // A suspended organisation that needs an order on every invoice can still add one.
  const adds = can("purchaseOrders.manage") && (orgActive || requiresPO);
  const queryClient = useQueryClient();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("any");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const orders = useQuery({
    queryKey: purchaseOrdersKey(orgId),
    queryFn: () => fetchPurchaseOrders(orgId),
  });
  const close = () => setDialog(null);
  const run = (change: () => Promise<unknown>) => async () => {
    try {
      await change();
    } catch (error) {
      throw new Error(refusalText(error));
    }
    await queryClient.invalidateQueries({ queryKey: purchaseOrdersKey(orgId) });
  };

  if (orders.isError && !orders.data) {
    return (
      <ErrorState
        title="We couldn’t load your purchase orders"
        description="They’re safe. Check your connection and try again."
        onRetry={() => void orders.refetch()}
      />
    );
  }
  if (!orders.data) return <PanelRowsSkeleton />;

  const today = todayKey();
  const all = orders.data;
  const rows = all.filter(
    (po) =>
      po.poNumber.toLowerCase().includes(q.trim().toLowerCase()) &&
      (status === "any" || poState(po, today) === status),
  );
  const add = adds && (
    <Button
      variant="ghost"
      className="min-h-10"
      onClick={() => setDialog({ kind: "form", po: null })}
    >
      Add one
    </Button>
  );
  const target = dialog?.po;

  return (
    <>
      <p className="text-sm text-muted-foreground">
        A purchase order is your finance team’s approval to spend up to an
        amount. Its number is printed on our invoices.
        {!adds && " Only an owner or finance can add or change one."}
      </p>
      <Panel title="Purchase orders" count={rows.length} action={add}>
        {all.length === 0 ? (
          <EmptyState
            className="px-5"
            title="No purchase orders yet"
            description="You only need one if your finance team asks for it."
          />
        ) : (
          <>
            <FilterBar
              className="border-b border-border px-4 py-3 sm:px-5"
              search={{
                label: "Search by number",
                value: q,
                onChange: setQ,
              }}
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: status,
                  onChange: setStatus,
                  options: STATUSES,
                },
              ]}
            />
            {rows.length === 0 && <NoResults />}
            <PanelRows>
              {rows.map((po) => {
                const doc = httpsHref(po.uploadedDocUrl);
                return (
                  <PanelRow
                    key={po.id}
                    title={po.poNumber}
                    detail={
                      <>
                        {usedBy(po)}
                        {po.validUntil && ` · until ${longDay(po.validUntil)}`}
                        {doc && (
                          <>
                            {" · "}
                            <a
                              href={doc}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline underline-offset-4"
                              aria-label={`Document of ${po.poNumber}`}
                            >
                              document
                            </a>
                          </>
                        )}
                      </>
                    }
                    status={
                      <span className="flex flex-wrap items-center gap-3">
                        <UsageMeter
                          used={po.totalAmountPaise - po.remainingAmountPaise}
                          total={po.totalAmountPaise}
                          label={`${rupees(po.remainingAmountPaise)} left`}
                        />
                        <StatusBadge
                          {...PO_STATE[poState(po, today)]}
                          size="sm"
                        />
                      </span>
                    }
                    actions={
                      manages && (
                        <More
                          label={`More for ${po.poNumber}`}
                          items={[
                            {
                              label: "Edit",
                              onSelect: () => setDialog({ kind: "form", po }),
                            },
                            ...(po.status === "ACTIVE" && !isUnused(po)
                              ? [
                                  {
                                    label: "Cancel it",
                                    destructive: true,
                                    onSelect: () =>
                                      setDialog({ kind: "cancel", po }),
                                  },
                                ]
                              : []),
                            ...(isUnused(po)
                              ? [
                                  {
                                    label: "Delete it",
                                    destructive: true,
                                    onSelect: () =>
                                      setDialog({ kind: "delete", po }),
                                  },
                                ]
                              : []),
                          ]}
                        />
                      )
                    }
                  />
                );
              })}
            </PanelRows>
          </>
        )}
      </Panel>
      {dialog?.kind === "form" && (
        <PurchaseOrderForm orgId={orgId} po={dialog.po} onClose={close} />
      )}
      {dialog?.kind === "cancel" && target && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && close()}
          title={`Cancel ${target.poNumber}?`}
          description="New invoices can’t use it. Past invoices keep its number."
          confirmLabel="Cancel it"
          cancelLabel="Keep it"
          tone="destructive"
          onConfirm={run(() =>
            patchPurchaseOrder(orgId, target.id, { status: "CANCELLED" }),
          )}
        />
      )}
      {dialog?.kind === "delete" && target && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && close()}
          title={`Delete ${target.poNumber}?`}
          description="Nothing uses it yet, so it can go. You’d need to add it again to use the number."
          confirmLabel="Delete"
          tone="destructive"
          onConfirm={run(() => deletePurchaseOrder(orgId, target.id))}
        />
      )}
    </>
  );
}
