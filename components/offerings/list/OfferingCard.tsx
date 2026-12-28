"use client";

import Link from "next/link";

import { WaitingCountBadge } from "@/components/booking/WaitingCountBadge";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { formatRole } from "@/components/collaborators/format";

import { useOfferingItem, type OfferingItemProps } from "./offering-item";
import { OFFERING_TYPE_LABEL } from "./offering-rows";

/** The grid view of one offering. */
export function OfferingCard(props: Readonly<OfferingItemProps>) {
  const { row } = props;
  const item = useOfferingItem(props);
  const facts = [
    ...item.offerFacts,
    ...(item.startFact ? [item.startFact] : []),
    ...(item.seatsFact ? [item.seatsFact] : []),
  ];

  return (
    <article className="flex h-full flex-col rounded-xl border border-border bg-card p-4 shadow-elevation-1 sm:p-5">
      <header className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">
              {OFFERING_TYPE_LABEL[row.type]}
            </span>
            {item.statusChip}
            {item.trialText && (
              <StatusBadge label={item.trialText} tone="info" size="sm" />
            )}
            {row.batch && (
              <StatusBadge
                label={`Batch ${row.batch.index} of ${row.batch.total}`}
                tone="neutral"
                size="sm"
              />
            )}
            {item.phaseBadge}
            <WaitingCountBadge count={row.waitingCount} />
            {row.isCollaborated && row.collaboratorRole && (
              <StatusBadge
                label={formatRole(row.collaboratorRole)}
                tone="info"
                size="sm"
              />
            )}
          </div>
          <h2 className="break-words text-sm font-semibold leading-snug text-foreground">
            {row.title}
          </h2>
        </div>
        {item.menu}
      </header>

      <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">
        {row.description || "No description yet."}
      </p>

      <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt className="sr-only">{fact.label}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>

      {item.setTimesHref && (
        <Link
          href={item.setTimesHref}
          className="inline-flex min-h-10 w-fit items-center text-[13px] font-medium text-foreground underline underline-offset-4 sm:min-h-8"
        >
          Set times
        </Link>
      )}

      {item.stats && (
        <p className="mt-3 text-[13px] text-muted-foreground">{item.stats}</p>
      )}

      {item.trialsHref && (
        <Link
          href={item.trialsHref}
          className="mt-2 inline-flex min-h-10 w-fit items-center text-[13px] font-medium text-foreground underline-offset-4 hover:underline sm:min-h-8"
        >
          {item.trialsContent}
        </Link>
      )}

      <footer className="mt-auto flex flex-wrap items-center gap-2 pt-4">
        {item.joinButton}
        {item.editButton}
        {item.shareButton}
      </footer>

      {item.dialogs}
    </article>
  );
}
