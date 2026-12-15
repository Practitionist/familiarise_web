"use client";

import { AlertTriangle, Loader2, Shield } from "lucide-react";
import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { OperatorTime } from "@/lib/time/operator-time";
import { toneTextClass, type Tone } from "@/lib/ui/tone";
import { cn } from "@/utils/tailwind";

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
  { key: "activeCalls", label: "Active calls" },
  {
    key: "pendingPayments",
    label: "Pending payments",
    path: "money/payments?status=PENDING",
  },
  { key: "upcomingAppointments", label: "Sessions in the next 4 hours" },
  {
    key: "pendingPayouts",
    label: "Pending payouts",
    path: "money/payouts?status=awaiting",
  },
  {
    key: "openDisputes",
    label: "Disputes needing a response",
    path: "money/disputes?state=needs_response",
  },
];

const RECOMMENDATION: Record<
  Preflight["recommendation"],
  { label: string; tone: Tone }
> = {
  SAFE: { label: "Safe to start", tone: "success" },
  CAUTION: { label: "Caution", tone: "warning" },
  RISKY: { label: "Risky", tone: "critical" },
};

function Figure({
  label,
  value,
  href,
}: Readonly<{ label: string; value: number; href?: string }>) {
  const number = (
    <span
      className={cn(
        "text-lg font-semibold tabular-nums",
        toneTextClass(value > 0 ? "warning" : "neutral"),
      )}
    >
      {value}
    </span>
  );
  return (
    <div className="rounded-md border border-border px-3 py-2 text-center">
      <p>
        {href ? (
          <Link href={href} className="underline underline-offset-2">
            {number}
          </Link>
        ) : (
          number
        )}
      </p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

/** What is in flight right now, so the operator can decide whether to wait. */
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
    <Section
      variant="card"
      title="Pre-flight check"
      actions={
        <Button onClick={onRun} disabled={loading} variant="outline" size="sm">
          {loading ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Shield className="mr-2 h-4 w-4" />
          )}
          Run check
        </Button>
      }
    >
      {preflight ? (
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <StatusBadge {...RECOMMENDATION[preflight.recommendation]} />
            <span className="text-xs text-muted-foreground">
              Checked <OperatorTime value={preflight.checkedAt} kind="time" />
            </span>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {FIGURES.map((figure) => (
              <Figure
                key={figure.key}
                label={figure.label}
                value={preflight[figure.key]}
                href={figure.path && `${basePath}/${figure.path}`}
              />
            ))}
          </div>
          {preflight.warnings.length > 0 && (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {preflight.warnings.map((warning) => (
                <li key={warning} className="flex items-start gap-1.5">
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden
                  />
                  {warning}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Run the check to see what is in flight before you start.
        </p>
      )}
    </Section>
  );
}
