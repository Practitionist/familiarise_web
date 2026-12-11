"use client";

import Link from "next/link";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ParkedCaptureRefundButton } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { BacklogItem } from "@/schemas/backoffice/system-backlog";

const MINUTE_MS = 60_000;

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function due(ms: number, deadline: boolean): string {
  if (!deadline) return age(ms);
  return ms < 0 ? `due in ${age(-ms)}` : `overdue by ${age(ms)}`;
}

/** A row action that asks for a reason and posts to an audited route. */
export interface PendingAction {
  title: string;
  description: string;
  confirmLabel: string;
  success: string;
  url: string;
  body: Record<string, unknown>;
}

const requeueAction = (webhookEventId: string): PendingAction => ({
  title: "Requeue this event",
  description: "Puts the event back in line for the next retry run.",
  confirmLabel: "Requeue",
  success: "Event requeued",
  url: `/api/admin/webhook-events/${encodeURIComponent(webhookEventId)}/requeue`,
  body: {},
});

const emailRetryAction = (emailId: string): PendingAction => ({
  title: "Send this email again",
  description: "The email is sent again exactly as it was written.",
  confirmLabel: "Retry",
  success: "Email queued to send again",
  url: "/api/admin/failed-emails",
  body: { ids: [emailId] },
});

/** The one action a row takes in place; nothing when it has none or the viewer may not take it. */
export function BacklogRowAction({
  item,
  canRefund,
  canRetryEmail,
  onAct,
  onSettled,
}: Readonly<{
  item: BacklogItem;
  canRefund: boolean;
  canRetryEmail: boolean;
  onAct: (action: PendingAction) => void;
  onSettled: () => void;
}>) {
  const action = item.action;
  if (!action) return null;
  if (action.kind === "parkedCaptureRefund") {
    return canRefund ? (
      <ParkedCaptureRefundButton action={action} onSettled={onSettled} />
    ) : null;
  }
  if (action.kind === "webhookRequeue") {
    return (
      <Button
        size="sm"
        variant="outline"
        onClick={() => onAct(requeueAction(action.webhookEventId))}
      >
        Requeue
      </Button>
    );
  }
  return canRetryEmail ? (
    <Button
      size="sm"
      variant="outline"
      onClick={() => onAct(emailRetryAction(action.emailId))}
    >
      Retry
    </Button>
  ) : null;
}

/** A queue's columns; `deadline` queues count to a deadline, the rest from when the row fell due. */
export function backlogColumns(
  deadline: boolean,
  basePath: string,
): ResponsiveColumn<BacklogItem>[] {
  return [
    {
      key: "what",
      header: "What",
      primary: true,
      cell: (item) => (
        <div className="space-y-1">
          <p>{item.state}</p>
          {item.note && (
            <p className="max-w-md text-xs font-normal text-muted-foreground">
              {item.note}
            </p>
          )}
          <CopyId value={item.id} />
        </div>
      ),
    },
    {
      key: "due",
      header: deadline ? "Deadline" : "Past due",
      className: "whitespace-nowrap tabular-nums",
      cell: (item) => due(item.ageMs, deadline),
    },
    {
      key: "attempts",
      header: "Attempts",
      className: "tabular-nums",
      cell: (item) => item.attempts ?? "—",
    },
    {
      key: "error",
      header: "Last error",
      cell: (item) =>
        item.lastError ? (
          <span
            title={item.lastError}
            className="line-clamp-2 max-w-xs text-xs text-muted-foreground"
          >
            {item.lastError}
          </span>
        ) : (
          "—"
        ),
    },
    {
      key: "open",
      header: "Open",
      className: "whitespace-nowrap text-xs",
      cell: (item) => (
        <span className="space-x-3">
          {item.links.map((link) => (
            <Link
              key={link.path}
              href={`${basePath}/${link.path}`}
              className="underline underline-offset-2"
            >
              {link.label}
            </Link>
          ))}
        </span>
      ),
    },
  ];
}

export const offersAction = (
  item: BacklogItem,
  canRefund: boolean,
  canRetryEmail: boolean,
): boolean => {
  const kind = item.action?.kind;
  if (kind === "parkedCaptureRefund") return canRefund;
  if (kind === "emailRetry") return canRetryEmail;
  return kind === "webhookRequeue";
};
