"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { z } from "zod";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { tdsReturnExportSchema } from "@/lib/backoffice/tds-schemas";
import { istDateKey } from "@/lib/compliance/ist-period";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

/** The query keys a recorded filing makes stale: the year's totals, what is due, and the quarter's rows. */
export const TDS_QUERY_KEY = "admin-tds";
export const TDS_QUARTER_QUERY_KEY = "admin-tds-quarter";

export interface FilingPeriod {
  financialYear: string;
  quarter: number;
}

interface FilingPayload extends FilingPeriod {
  filingDate: string;
  ackNumber?: string;
  isReportedInForm26Q: boolean;
  /** The return export the filing is for; only a filed quarter names one. */
  exportedAt?: string;
  reason: string;
}

const NO_EXPORT =
  "This quarter has no return export yet. Run the TDS return draft job and file its CSV first.";

const filingAnswerSchema = z
  .object({ error: z.string().optional(), message: z.string().optional() })
  .catch({});

async function recordFiling(payload: FilingPayload) {
  const res = await fetch("/api/admin/tds", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = filingAnswerSchema.parse(await res.json().catch(() => null));
  if (!res.ok) {
    throw new Error(json.error ?? "Couldn't save the filing. Try again.");
  }
  return json;
}

/** Records that a quarter's return was filed, or that it is not filed yet. */
export function RecordFilingDialog({
  period,
  onClose,
}: Readonly<{ period: FilingPeriod; onClose: () => void }>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // Today in India, which is the date a filing made now is recorded under.
  const [filingDate, setFilingDate] = useState(() => istDateKey(new Date()));
  const [ackNumber, setAckNumber] = useState("");
  const [reason, setReason] = useState("");
  const [isReportedInForm26Q, setIsReportedInForm26Q] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { financialYear, quarter } = period;
  const returnExport = useQuery({
    queryKey: [TDS_QUERY_KEY, "export", financialYear, quarter],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/tds?view=export&fy=${financialYear}&quarter=${quarter}`,
        ),
        tdsReturnExportSchema,
        "Couldn't load the quarter's return export",
      ),
  });
  const exported = returnExport.data?.export;

  const filingMutation = useMutation({
    mutationFn: recordFiling,
    onSuccess: (data) => {
      toast({ title: "Filing saved", description: data.message });
      void queryClient.invalidateQueries({ queryKey: [TDS_QUERY_KEY] });
      void queryClient.invalidateQueries({
        queryKey: [TDS_QUARTER_QUERY_KEY],
      });
      onClose();
    },
    onError: (err: Error) => {
      setError(err.message);
      // The refusal may be that a newer export replaced the one shown.
      void queryClient.invalidateQueries({
        queryKey: [TDS_QUERY_KEY, "export"],
      });
    },
  });

  const save = () => {
    setError(null);
    if (reason.trim().length < 5) {
      setError("Give a reason of at least 5 characters.");
      return;
    }
    if (isReportedInForm26Q && !exported) {
      setError(
        returnExport.isSuccess
          ? NO_EXPORT
          : "The quarter's return export has not loaded. Try again.",
      );
      return;
    }
    filingMutation.mutate({
      financialYear,
      quarter,
      filingDate,
      ackNumber: ackNumber.trim() || undefined,
      isReportedInForm26Q,
      exportedAt: isReportedInForm26Q ? exported?.exportedAt : undefined,
      reason: reason.trim(),
    });
  };

  return (
    <ResponsiveModal open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveModalContent className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>
            Record Form 26Q (Form 140) filing for FY {financialYear} Q{quarter}
          </ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="tds-filing-date">Filing date (IST)</Label>
              <Input
                id="tds-filing-date"
                type="date"
                value={filingDate}
                onChange={(e) => setFilingDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tds-ack-no">Acknowledgement number</Label>
              <Input
                id="tds-ack-no"
                value={ackNumber}
                onChange={(e) => setAckNumber(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="tds-reported-flag">Filing status</Label>
            <Select
              value={isReportedInForm26Q ? "FILED" : "PENDING"}
              onValueChange={(v) => setIsReportedInForm26Q(v === "FILED")}
            >
              <SelectTrigger id="tds-reported-flag">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="FILED">Filed</SelectItem>
                <SelectItem value="PENDING">Not filed yet</SelectItem>
              </SelectContent>
            </Select>
            {isReportedInForm26Q && returnExport.isSuccess && (
              <p className="text-xs text-muted-foreground">
                {exported
                  ? `Marks the ${exported.recordCount} records in the return export of ${formatOperatorInstant(exported.exportedAt)}. Records added after it stay not filed.`
                  : NO_EXPORT}
              </p>
            )}
            {isReportedInForm26Q && returnExport.isError && (
              <ErrorState
                title="Couldn't load the quarter's return export"
                onRetry={() => void returnExport.refetch()}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="tds-audit-reason">Reason</Label>
            <Input
              id="tds-audit-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="For example: filed the quarterly return on TRACES"
            />
          </div>

          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={filingMutation.isPending}>
            {filingMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />{" "}
                Saving…
              </>
            ) : (
              "Save filing"
            )}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
