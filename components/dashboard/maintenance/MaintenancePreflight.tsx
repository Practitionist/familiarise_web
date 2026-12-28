"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Lines,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

import type { Preflight } from "./maintenance-schemas";

type FigureKey =
  | "activeCalls"
  | "pendingPayments"
  | "upcomingAppointments"
  | "pendingPayouts"
  | "openDisputes";

/**
 * Each figure and, where a list filters to exactly the rows it counts, that
 * list. Live calls come from the video service and the next-four-hours count
 * is of sessions, so neither has a list that matches.
 */
const FIGURES: { key: FigureKey; label: string; path?: string }[] = [
  { key: "activeCalls", label: "Calls going on" },
  {
    key: "pendingPayments",
    label: "Payments not finished",
    path: "money/payments?status=PENDING",
  },
  { key: "upcomingAppointments", label: "Sessions in the next 4 hours" },
  {
    key: "pendingPayouts",
    label: "Payouts waiting",
    path: "money/payouts?status=awaiting",
  },
  {
    key: "openDisputes",
    label: "Disputes that need our evidence",
    path: "money/disputes?state=needs_response",
  },
];

const RECOMMENDATION: Record<
  Preflight["recommendation"],
  { label: string; tone: Tone }
> = {
  SAFE: { label: "A good moment", tone: "success" },
  CAUTION: { label: "Better to wait", tone: "warning" },
  RISKY: { label: "Wait if you can", tone: "critical" },
};

/** What is going on right now, so the operator can decide whether to wait. */
export function MaintenancePreflight({
  preflight,
  loading,
  onRun,
}: Readonly<{
  preflight: Preflight | null;
  loading: boolean;
  onRun: () => void;
}>) {
  const { basePath } = useBackofficeCapability();
  return (
    <Panel
      title="Is it a good moment?"
      action={
        <Button
          onClick={onRun}
          disabled={loading}
          variant="outline"
          className="min-h-10"
        >
          {loading ? "Looking…" : "Look now"}
        </Button>
      }
    >
      {preflight ? (
        <>
          <Lines
            items={[
              [
                "Our advice",
                <StatusBadge
                  key="advice"
                  {...RECOMMENDATION[preflight.recommendation]}
                />,
                <>
                  Looked at{" "}
                  <OperatorTime value={preflight.checkedAt} kind="time" />
                </>,
              ],
              ...FIGURES.map((figure): Line => [
                figure.label,
                figure.path && preflight[figure.key] > 0 ? (
                  <Link
                    key={figure.key}
                    href={`${basePath}/${figure.path}`}
                    className="font-medium underline underline-offset-4"
                  >
                    {preflight[figure.key]}
                  </Link>
                ) : (
                  preflight[figure.key]
                ),
              ]),
            ]}
          />
          {preflight.warnings.length > 0 && (
            <ul className="space-y-1 border-t border-border px-4 py-3 text-sm text-muted-foreground sm:px-5">
              {preflight.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="p-4 text-sm text-muted-foreground sm:p-5">
          Shows the calls, payments and payouts going on right now, before you
          pause or close anything.
        </p>
      )}
    </Panel>
  );
}
