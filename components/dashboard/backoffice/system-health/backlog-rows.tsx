"use client";

import Link from "next/link";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { plural } from "@/components/dashboard/backoffice/money/money-parts";
import { ParkedCaptureRefundButton } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { Button } from "@/components/ui/button";
import type { BacklogItem } from "@/schemas/backoffice/system-backlog";

const MINUTE_MS = 60_000;

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 48
    ? plural(hours, "hour")
    : plural(Math.floor(hours / 24), "day");
}

function due(ms: number, deadline: boolean): string {
  if (!deadline) return `${age(ms)} ago`;
  return ms < 0 ? `${age(-ms)} left` : `${age(ms)} late`;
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
  title: "Try this message again?",
  description: "It goes back in line, and the next run reads it again.",
  confirmLabel: "Try again",
  success: "It is back in line",
  url: `/api/admin/webhook-events/${encodeURIComponent(webhookEventId)}/requeue`,
  body: {},
});

const emailRetryAction = (emailId: string): PendingAction => ({
  title: "Send this email again?",
  description: "It goes again exactly as it was written.",
  confirmLabel: "Send it",
  success: "The email is in line to go again",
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
        variant="outline"
        onClick={() => onAct(requeueAction(action.webhookEventId))}
      >
        Try again
      </Button>
    );
  }
  return canRetryEmail ? (
    <Button
      variant="outline"
      onClick={() => onAct(emailRetryAction(action.emailId))}
    >
      Send again
    </Button>
  ) : null;
}

/** One stuck thing: what it is, how long, what went wrong, where to look, and its one action. */
export function BacklogRow({
  item,
  deadline,
  basePath,
  ...act
}: Readonly<
  {
    item: BacklogItem;
    /** The queue counts to a deadline; the rest count from when the row fell due. */
    deadline: boolean;
    basePath: string;
  } & Omit<Parameters<typeof BacklogRowAction>[0], "item">
>) {
  const facts = [
    due(item.ageMs, deadline),
    item.attempts !== null &&
      item.attempts > 0 &&
      `tried ${plural(item.attempts, "time")}`,
  ].filter(Boolean);
  return (
    <ListRow
      roomy
      title={item.state}
      detail={
        <>
          <span className="block">
            {facts.join(" · ")}
            {item.links.map((link) => (
              <span key={link.path}>
                {" · "}
                <Link
                  href={`${basePath}/${link.path}`}
                  className="underline underline-offset-4"
                >
                  {link.label}
                </Link>
              </span>
            ))}
          </span>
          {item.lastError && <span className="block">“{item.lastError}”</span>}
          {item.note && <span className="block">{item.note}</span>}
          <CopyId value={item.id} />
        </>
      }
      actions={item.action && <BacklogRowAction item={item} {...act} />}
    />
  );
}
