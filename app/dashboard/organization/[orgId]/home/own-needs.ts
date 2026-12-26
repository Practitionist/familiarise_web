/** "Needs you" rows that are the viewer's own, whatever their role. */
import type { ActionItem } from "@/lib/enterprise/org-activation";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

import type { EvidenceRow } from "./overview-queries";
import { rupees } from "./OverviewParts";

/** Questions from a support case that wait on the viewer's answer. */
export function evidenceItems(
  rows: EvidenceRow[],
  orgId: string,
  zone: string,
): ActionItem[] {
  const open = rows
    .filter((r) => !r.respondedAt && !r.cancelledAt && !r.caseClosed)
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  const [first] = open;
  if (!first) return [];
  const due = formatInViewerZone(first.dueAt, zone, "d MMMM");
  const one = open.length === 1;
  return [
    {
      key: "document:evidence",
      severity: "warning",
      title: one
        ? "One support case needs your reply"
        : `${open.length} support cases need your reply`,
      body: one ? `Reply by ${due}.` : `The earliest is due ${due}.`,
      ctaLabel: "Reply",
      ctaHref: `/dashboard/organization/${orgId}/support/evidence/${first.id}`,
    },
  ];
}

export function requestItems(count: number, orgId: string): ActionItem[] {
  if (count === 0) return [];
  return [
    {
      key: "pending-requests",
      severity: "warning",
      title: `${count} ${count === 1 ? "person" : "people"} asked to book you`,
      body: "Reply before their requests run out.",
      ctaLabel: "Reply",
      ctaHref: `/dashboard/organization/${orgId}/requests`,
    },
  ];
}

export function owedItems(owed: {
  count: number;
  paise: number;
  programs: string[];
}): ActionItem[] {
  if (owed.count === 0) return [];
  const what =
    owed.count === 1 ? "one extra session" : `${owed.count} extra sessions`;
  return [
    {
      key: "pay:own",
      severity: "critical",
      title: `You owe ${rupees(owed.paise)} for ${what}`,
      body: `On ${owed.programs.join(", ")}.`,
      ctaLabel: "Pay",
      ctaHref: "/dashboard/overage",
    },
  ];
}
