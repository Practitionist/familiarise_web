"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { TakedownProductButton } from "@/components/dashboard/backoffice/products/TakedownProductButton";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type { PersonLike } from "@/lib/backoffice/person";
import {
  productReportDismissRequest,
  productRestoreRequest,
} from "@/lib/backoffice/product-takedown";
import { formatReportReference } from "@/lib/moderation/report-reference";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

const REASON = { label: "Reason (kept in the activity log)" };

export interface OpenProductReport {
  id: string;
  reason: string;
  /** ISO instant. */
  createdAt: string;
  reporter: PersonLike;
}

/**
 * The decision on a product: dismiss an open report, take the product down,
 * or lift a takedown. Each asks why and re-reads the page when it is done.
 */
export function ProductDecision({
  product,
  openReports,
  canModerate,
  canRestore,
}: Readonly<{
  product: {
    id: string;
    title: string;
    /** ISO instant, or null while the product is not taken down. */
    takenDownAt: string | null;
    takedownReason: string | null;
  };
  openReports: OpenProductReport[];
  canModerate: boolean;
  /** Lifting a takedown is admin-only. */
  canRestore: boolean;
}>) {
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();

  // The page is server-rendered; the tab counts and the Products list are client reads.
  const settled = (title: string) => {
    toast({ title });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-products"] });
    router.refresh();
  };

  const dismiss = async (reportId: string, reason: string) => {
    const { url, body } = productReportDismissRequest(
      product.id,
      reportId,
      reason,
    );
    await callOpsDoor(url, body);
    settled("Report dismissed");
  };

  const restore = async (reason: string) => {
    const { url, body } = productRestoreRequest(product.id, reason);
    await callOpsDoor(url, body);
    settled(`${product.title} is restored`);
  };

  return (
    <div className="space-y-4 p-4 sm:p-5">
      <div className="space-y-3">
        <p className="text-sm font-medium">
          {openReports.length === 0
            ? "No open reports"
            : `Open reports (${openReports.length})`}
        </p>
        {openReports.map((report) => (
          <div
            key={report.id}
            className="space-y-2 rounded-lg border border-border p-3 text-sm"
          >
            <PersonCell person={report.reporter} />
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {report.reason}
            </p>
            <p
              className="text-xs text-muted-foreground"
              title={formatOperatorInstant(report.createdAt)}
            >
              {formatReportReference(report.id)}, reported{" "}
              {formatDistanceToNow(new Date(report.createdAt))} ago
            </p>
            {canModerate && (
              <ConfirmDialog
                trigger={
                  <Button variant="outline" className="min-h-10">
                    Dismiss report
                  </Button>
                }
                title="Dismiss this report?"
                description="The report closes and the product stays as it is."
                confirmLabel="Dismiss report"
                requireReason={REASON}
                onConfirm={({ reason = "" }) => dismiss(report.id, reason)}
              />
            )}
          </div>
        ))}
      </div>

      {product.takenDownAt ? (
        <div className="space-y-2 border-t border-border pt-4 text-sm">
          <p className="font-medium">
            Taken down {formatOperatorInstant(product.takenDownAt)}
          </p>
          {product.takedownReason && (
            <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
              {product.takedownReason}
            </p>
          )}
          {canRestore && (
            <ConfirmDialog
              trigger={
                <Button variant="outline" className="min-h-10">
                  Restore
                </Button>
              }
              title="Restore this product?"
              description={`Buyers of ${product.title} can download it again. It stays archived and off sale until its owner publishes it.`}
              confirmLabel="Restore"
              requireReason={REASON}
              onConfirm={({ reason = "" }) => restore(reason)}
            />
          )}
        </div>
      ) : (
        canModerate && (
          <div className="border-t border-border pt-4">
            <TakedownProductButton
              product={{ id: product.id, title: product.title }}
            />
          </div>
        )
      )}
    </div>
  );
}
