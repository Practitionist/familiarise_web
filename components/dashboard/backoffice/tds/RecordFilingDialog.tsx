"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { Choice, TextField } from "@/components/dashboard/form/fields";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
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
  "This quarter has no return file yet. Run the job that makes the TDS return, and file that first.";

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
  const [filed, setFiled] = useState(true);

  const { financialYear, quarter } = period;
  const returnExport = useQuery({
    queryKey: [TDS_QUERY_KEY, "export", financialYear, quarter],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/tds?view=export&fy=${financialYear}&quarter=${quarter}`,
        ),
        tdsReturnExportSchema,
        "The quarter’s return file could not be loaded",
      ),
  });
  const exported = returnExport.data?.export;

  const save = async (reason: string) => {
    if (filed && !exported) {
      throw new Error(
        returnExport.isSuccess
          ? NO_EXPORT
          : "The quarter’s return file has not loaded. Try again.",
      );
    }
    try {
      const saved = await recordFiling({
        financialYear,
        quarter,
        filingDate,
        ackNumber: ackNumber.trim() || undefined,
        isReportedInForm26Q: filed,
        exportedAt: filed ? exported?.exportedAt : undefined,
        reason,
      });
      toast({ title: "Filing saved", description: saved.message });
      void queryClient.invalidateQueries({ queryKey: [TDS_QUERY_KEY] });
      void queryClient.invalidateQueries({
        queryKey: [TDS_QUARTER_QUERY_KEY],
      });
    } catch (error) {
      // The refusal may be that a newer return file replaced the one shown.
      void queryClient.invalidateQueries({
        queryKey: [TDS_QUERY_KEY, "export"],
      });
      throw error;
    }
  };

  let filedNote: React.ReactNode = "Reading the quarter’s return file…";
  if (returnExport.isError)
    filedNote = (
      <>
        The quarter’s return file could not be loaded.{" "}
        <button
          type="button"
          className="underline"
          onClick={() => void returnExport.refetch()}
        >
          Try again
        </button>
      </>
    );
  else if (returnExport.isSuccess)
    filedNote = exported
      ? `Marks the ${exported.recordCount} records in the return file of ${formatOperatorInstant(exported.exportedAt)}. Records added after it stay not filed.`
      : NO_EXPORT;

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Form 26Q (Form 140) for FY ${financialYear} Q${quarter}`}
      description="Notes what our accountant filed with the tax office. It files nothing itself."
      confirmLabel="Save the filing"
      requireReason={{
        placeholder: "For example: filed the quarterly return on TRACES",
      }}
      onConfirm={({ reason }) => save(reason ?? "")}
    >
      <Choice<"filed" | "not-filed">
        hideLegend
        legend="Was it filed?"
        value={filed ? "filed" : "not-filed"}
        onChange={(value) => setFiled(value === "filed")}
        options={[
          { value: "filed", title: "It is filed", detail: filedNote },
          {
            value: "not-filed",
            title: "It isn’t filed yet",
            detail: "Takes back a filing noted by mistake.",
          },
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="tds-filing-date"
          label="Day it was filed (India)"
          type="date"
          value={filingDate}
          onChange={setFilingDate}
        />
        <TextField
          id="tds-ack-no"
          label="Acknowledgement number"
          value={ackNumber}
          onChange={setAckNumber}
          hint="Leave it empty if there is none yet."
        />
      </div>
    </ConfirmDialog>
  );
}
