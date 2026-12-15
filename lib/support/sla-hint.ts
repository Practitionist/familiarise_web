import type { Tone } from "@/lib/ui/tone";

import { SLA_ACK_AT_RISK_MS, SLA_RESOLUTION_AT_RISK_MS } from "./inbox-query";
import type { SlaState } from "./sla";

const HOUR_MS = 3_600_000;
const hours = (ms: number) => Math.max(1, Math.round(Math.abs(ms) / HOUR_MS));

/** "5h" under two days, "2d 3h" / "7d" from 48 hours up. */
function countdown(ms: number): string {
  const total = hours(ms);
  if (total < 48) return `${total}h`;
  const days = Math.floor(total / 24);
  const rest = total % 24;
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

export type DeadlineKind = "reply" | "resolution" | "decision";

/** One running deadline on a case; `ms` is the time left, negative once it has passed. */
export interface CaseDeadline {
  kind: DeadlineKind;
  ms: number;
}

const WORDS: Record<DeadlineKind, { ahead: string; past: string }> = {
  reply: { ahead: "Reply in", past: "Reply past by" },
  resolution: { ahead: "Resolve in", past: "Resolution past by" },
  decision: { ahead: "Decide in", past: "Decision past by" },
};

const SOON_MS: Record<DeadlineKind, number> = {
  reply: SLA_ACK_AT_RISK_MS,
  resolution: SLA_RESOLUTION_AT_RISK_MS,
  decision: SLA_RESOLUTION_AT_RISK_MS,
};

/** The case's running deadlines, nearest first. `decisionMs` is a conduct removal's decision clock. */
export function caseDeadlines(
  sla: SlaState | null | undefined,
  decisionMs: number | null = null,
): CaseDeadline[] {
  const all: CaseDeadline[] = [];
  if (sla && sla.msToAckDue !== null)
    all.push({ kind: "reply", ms: sla.msToAckDue });
  if (sla && sla.msToResolutionDue !== null)
    all.push({ kind: "resolution", ms: sla.msToResolutionDue });
  if (decisionMs !== null) all.push({ kind: "decision", ms: decisionMs });
  return all.sort((a, b) => a.ms - b.ms);
}

/** A deadline in words: "Reply in 2h", "Reply past by 1h". */
export function deadlineChip(deadline: CaseDeadline): {
  label: string;
  tone: Tone;
} {
  const words = WORDS[deadline.kind];
  if (deadline.ms < 0)
    return {
      label: `${words.past} ${countdown(deadline.ms)}`,
      tone: "critical",
    };
  return {
    label: `${words.ahead} ${countdown(deadline.ms)}`,
    tone: deadline.ms <= SOON_MS[deadline.kind] ? "warning" : "neutral",
  };
}

/** The one chip a case shows: its nearest deadline, or that its clock waits on the customer. */
export function nearestDeadlineChip(
  sla: SlaState | null | undefined,
  decisionMs: number | null = null,
): { label: string; tone: Tone } | null {
  const [nearest] = caseDeadlines(sla, decisionMs);
  if (!nearest) return null;
  if (nearest.ms >= 0 && sla?.paused)
    return { label: "Waiting on customer", tone: "neutral" };
  return deadlineChip(nearest);
}
