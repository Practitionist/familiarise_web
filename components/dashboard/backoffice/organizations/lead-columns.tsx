"use client";

import type { LeadStatus } from "@prisma/client";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { LeadRow } from "@/lib/backoffice/people-list-schemas";
import {
  LEAD_SOURCE_LABEL,
  LEAD_STATUS,
  leadStatus,
} from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

/** The pipeline's statuses in order, one tab each. */
export const LEAD_STATUSES: readonly LeadStatus[] = [
  "NEW",
  "CONTACTED",
  "QUALIFIED",
  "CLOSED_WON",
  "CLOSED_LOST",
];

/** The moves the transition route allows from each status; a row offers only these. */
const NEXT_STATUSES: Record<LeadStatus, readonly LeadStatus[]> = {
  NEW: ["CONTACTED", "CLOSED_LOST"],
  CONTACTED: ["QUALIFIED", "CLOSED_LOST"],
  QUALIFIED: ["CLOSED_WON", "CLOSED_LOST"],
  CLOSED_WON: [],
  CLOSED_LOST: [],
};

/** Who a lead is from, as its row and its dialogs name it. */
export const leadName = (lead: LeadRow) => lead.companyName ?? lead.contactName;

export interface LeadColumnsInput {
  expandedIds: ReadonlySet<string>;
  /** A status change is in flight; the selects wait for it. */
  busy: boolean;
  onToggleExpand: (id: string) => void;
  onMove: (lead: LeadRow, to: LeadStatus) => void;
}

/** The organisation, and under it once opened: the subject, the full message and how to reply. */
function OrganisationCell({
  lead,
  input,
}: Readonly<{ lead: LeadRow; input: LeadColumnsInput }>) {
  const expanded = input.expandedIds.has(lead.id);
  const panelId = `lead-message-${lead.id}`;
  return (
    <div className="min-w-0 max-w-xl space-y-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => input.onToggleExpand(lead.id)}
        className="rounded-sm text-left font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {lead.companyName ?? "No organisation given"}
      </button>
      <p className="truncate text-sm font-normal text-muted-foreground">
        {lead.subject}
      </p>
      {expanded && (
        <div id={panelId} className="space-y-3 font-normal">
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
            {lead.message}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="outline" asChild>
              <a href={`mailto:${lead.contactEmail}`}>Reply by email</a>
            </Button>
            {lead.phone && <CopyId value={lead.phone} label="phone" />}
          </div>
        </div>
      )}
    </div>
  );
}

function ContactCell({ lead }: Readonly<{ lead: LeadRow }>) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="font-medium text-foreground">{lead.contactName}</p>
      <CopyId value={lead.contactEmail} label="email" />
    </div>
  );
}

/** The status as a select of the moves the pipeline allows; a closed lead shows its status only. */
function StatusCell({
  lead,
  input,
}: Readonly<{ lead: LeadRow; input: LeadColumnsInput }>) {
  const next = NEXT_STATUSES[lead.status];
  if (next.length === 0) {
    return <StatusBadge {...leadStatus(lead.status)} size="sm" />;
  }
  return (
    <Select
      value={lead.status}
      disabled={input.busy}
      onValueChange={(value) => {
        const to = next.find((status) => status === value);
        if (to) input.onMove(lead, to);
      }}
    >
      <SelectTrigger
        className="w-36"
        aria-label={`Status of the lead from ${leadName(lead)}`}
      >
        {/* The current status is not one of the moves, so the trigger names it itself. */}
        <SelectValue>{LEAD_STATUS[lead.status].label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {next.map((status) => (
          <SelectItem key={status} value={status}>
            {LEAD_STATUS[status].label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The leads table: when, which organisation, who to contact, where it came from and its status. */
export function leadColumns(
  input: LeadColumnsInput,
): ResponsiveColumn<LeadRow>[] {
  return [
    {
      key: "received",
      header: "Received",
      className: "whitespace-nowrap text-sm text-muted-foreground",
      cell: (lead) => <OperatorTime value={lead.createdAt} />,
    },
    {
      key: "organisation",
      header: "Organisation",
      primary: true,
      cell: (lead) => <OrganisationCell lead={lead} input={input} />,
    },
    {
      key: "contact",
      header: "Contact",
      cell: (lead) => <ContactCell lead={lead} />,
    },
    {
      key: "source",
      header: "Source",
      cell: (lead) => LEAD_SOURCE_LABEL[lead.sourceCategory],
    },
    {
      key: "status",
      header: "Status",
      cell: (lead) => <StatusCell lead={lead} input={input} />,
    },
  ];
}
