"use client";

import Link from "next/link";

import { formatRole } from "@/components/collaborators/format";
import { PanelRow } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";

import {
  useOfferingItem,
  type OfferingFact,
  type OfferingItemProps,
} from "./offering-item";
import { OFFERING_TYPE_LABEL } from "./offering-rows";

/** The list view of one offering: title and chip, a facts line, its buttons. */
export function OfferingRowItem(props: Readonly<OfferingItemProps>) {
  const { row } = props;
  const item = useOfferingItem(props);
  const batch: OfferingFact | null = row.batch
    ? {
        label: "Batch",
        value: (
          <span className="font-medium text-foreground">
            Batch {row.batch.index} of {row.batch.total}
          </span>
        ),
      }
    : null;
  // A batch leads with what tells it apart from its siblings.
  const facts: OfferingFact[] = [
    { label: "Type", value: OFFERING_TYPE_LABEL[row.type] },
    ...(batch ? [batch] : []),
    ...(batch && item.startFact ? [item.startFact] : []),
    ...item.offerFacts,
    ...(item.seatsFact ? [item.seatsFact] : []),
    ...(!batch && item.startFact ? [item.startFact] : []),
    ...(item.trialText ? [{ label: "Trial", value: item.trialText }] : []),
    ...(row.waitingCount > 0
      ? [{ label: "Waiting list", value: `${row.waitingCount} waiting` }]
      : []),
    ...(row.isCollaborated && row.collaboratorRole
      ? [{ label: "Your role", value: formatRole(row.collaboratorRole) }]
      : []),
  ];

  return (
    <PanelRow
      className="py-3 [&>div:first-child]:basis-72"
      title={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="min-w-0 break-words">{row.title}</h2>
          {item.statusChip}
          {item.phaseBadge}
        </div>
      }
      detail={
        <>
          <dl className="mt-0.5 flex flex-wrap gap-x-1.5">
            {facts.map((fact) => (
              <div
                key={fact.label}
                className="after:ml-1.5 after:content-['·'] last:after:hidden"
              >
                <dt className="sr-only">{fact.label}</dt>
                <dd className="inline">{fact.value}</dd>
              </div>
            ))}
          </dl>
          {item.stats && <p>{item.stats}</p>}
        </>
      }
      actions={
        <>
          {item.joinButton}
          {item.setTimesHref && (
            <Button asChild variant="outline" className="min-h-10">
              <Link href={item.setTimesHref}>Set times</Link>
            </Button>
          )}
          {item.editButton}
          {item.shareButton}
          {item.trialsHref && (
            <Button asChild variant="ghost" className="min-h-10">
              <Link href={item.trialsHref}>{item.trialsContent}</Link>
            </Button>
          )}
          {item.menu}
          {item.dialogs}
        </>
      }
    />
  );
}
