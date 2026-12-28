"use client";

import { useRouter } from "next/navigation";

import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import {
  MANUAL_RUN_WARNING,
  MANUAL_RUN_WORDS,
} from "@/lib/backoffice/manual-run-words";
import type { JobLine } from "@/lib/backoffice/job-health";
import { reconcileCheckWord } from "@/lib/backoffice/reconcile-jobs";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import { reconcileFeedbackSchema } from "@/schemas/backoffice/reconciliation";

import { JOB_RUNS_QUERY_KEY } from "./JobRunsDrawer";
import { RECONCILE_QUERY_KEY } from "./system-health-queries";

/** Runs one job now, outside its schedule; a job that moves money or cancels bookings asks for its word. */
export function RunJobDialog({
  job,
  onRun,
  onClose,
}: Readonly<{
  job: SystemJobRow;
  /** Throws a refusal, which the dialog shows. */
  onRun: (reason: string, typed: string | undefined) => Promise<void>;
  onClose: () => void;
}>) {
  const word = MANUAL_RUN_WORDS[job.id];
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Run “${job.title}” now?`}
      description={[
        job.operatorDescription && `${job.operatorDescription}.`,
        `It normally runs by itself: ${job.schedule}.`,
      ]
        .filter(Boolean)
        .join(" ")}
      confirmLabel="Run it"
      tone={job.confirmPhrase ? "destructive" : "default"}
      requireReason={{}}
      requireTyped={job.confirmPhrase ?? undefined}
      warning={word && MANUAL_RUN_WARNING[word]}
      onConfirm={({ reason, typed }) => onRun(reason ?? "", typed)}
    />
  );
}

/** What a finished check says: how much it looked at. A short batch can have run out of time, so it never says that was all. */
function checkedText(data: Record<string, unknown>): string {
  const batch = reconcileFeedbackSchema.safeParse(data).data?.batch;
  if (!batch) return "Check finished";
  return batch.full
    ? `Checked ${batch.processed}. There may be more, so run it again`
    : `Checked ${batch.processed}`;
}

/** Runs one part of a money check, for the operator who wants an answer before its next run. */
export function CheckDialog({
  line,
  label,
  onClose,
}: Readonly<{ line: JobLine; label: string; onClose: () => void }>) {
  const router = useRouter();
  const door = useDoor([RECONCILE_QUERY_KEY, JOB_RUNS_QUERY_KEY]);
  const { check } = line;
  const word = check ? reconcileCheckWord(check) : undefined;
  if (!check) return null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        check === "ledgers"
          ? "Check our books now?"
          : `Run one part of “${line.name}”?`
      }
      description={
        check === "ledgers"
          ? "It compares every total with the payments behind it. An organisation’s wallet that doesn’t match is frozen, so nothing more is spent from it."
          : "It looks at one batch. Run it again if more is left."
      }
      confirmLabel={label}
      tone={word ? "destructive" : "default"}
      requireReason={{}}
      requireTyped={word}
      warning={word && MANUAL_RUN_WARNING[word]}
      onConfirm={async ({ reason, typed }) => {
        await door(
          `/api/admin/reconcile/${check}`,
          { reason, ...(typed ? { confirm: typed } : {}) },
          checkedText,
        );
        // The page's figures are read on the server.
        router.refresh();
      }}
    />
  );
}
