import Link from "next/link";
import type { ReactNode } from "react";
import {
  CalendarClock,
  CalendarPlus,
  CircleAlert,
  CreditCard,
  FileText,
  Handshake,
  BellRing,
  Inbox,
  Landmark,
  RefreshCw,
  Star,
  type LucideIcon,
} from "lucide-react";

import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import type { ActionItem } from "@/lib/enterprise/org-activation";

/** Keyed by the part of an item's key before the colon. */
const ICONS: Record<string, LucideIcon> = {
  "pending-requests": Inbox,
  "reschedule-reply": CalendarClock,
  reschedule: CalendarClock,
  "missed-webinar": CalendarPlus,
  "make-up": CalendarPlus,
  "documents-review": FileText,
  document: FileText,
  "collab-invites": Handshake,
  "reviews-reply": Star,
  rate: Star,
  "payout-setup": Landmark,
  pay: CreditCard,
  alert: BellRing,
  "renew-subscription": RefreshCw,
  "past-due-invoices": CreditCard,
  "wallet-low": CreditCard,
  "contract-expiring": RefreshCw,
  "credit-pool-near-cap": CalendarClock,
  "pending-overages": CalendarClock,
  "suspended-member-sessions": CalendarClock,
  "unscheduled-bookings": Inbox,
  "unsent-invitations": BellRing,
  "payout-approval": Landmark,
  "stuck-payouts": Landmark,
};

/** A longer button may drop under the text rather than squeeze it. */
const LONG_LABEL = 12;

/** A row whose buttons are its own: a payment link, or an alert to act on. */
export interface NeedsRow {
  key: string;
  title: ReactNode;
  body: ReactNode;
  actions: ReactNode;
}

/** Everything blocked on the viewer, one row and one button each. */
export function NeedsList({
  items,
  emptyText,
  incomplete = false,
  checking = false,
  footer,
}: Readonly<{
  items: (ActionItem | NeedsRow)[];
  /** Said when nothing is waiting. */
  emptyText: string;
  /** Part of the list could not be read, so an empty list proves nothing. */
  incomplete?: boolean;
  /** Part of the list is still being read. */
  checking?: boolean;
  /** One line under the rows, e.g. where the rows can be managed. */
  footer?: ReactNode;
}>) {
  return (
    <Panel title="Needs you" count={items.length || undefined}>
      {items.length > 0 && (
        <PanelRows>
          {items.map((item) => {
            const Icon = ICONS[item.key.split(":")[0]] ?? CircleAlert;
            const custom = "actions" in item;
            return (
              <PanelRow
                key={item.key}
                // A short button stays on the title's line at phone width.
                className={
                  custom || item.ctaLabel.length > LONG_LABEL
                    ? undefined
                    : "flex-nowrap"
                }
                leading={
                  <Icon
                    className="h-[18px] w-[18px] text-muted-foreground"
                    aria-hidden
                  />
                }
                title={item.title}
                detail={item.body}
                actions={
                  custom ? (
                    item.actions
                  ) : (
                    <Button asChild variant="outline" className="min-h-10">
                      <Link
                        href={item.ctaHref}
                        aria-label={`${item.ctaLabel}: ${item.title}`}
                      >
                        {item.ctaLabel}
                      </Link>
                    </Button>
                  )
                }
              />
            );
          })}
        </PanelRows>
      )}
      {incomplete && (
        <p role="status" className="px-4 py-3 text-sm sm:px-5">
          We couldn&apos;t check everything. Refresh the page to try again.
        </p>
      )}
      {!incomplete && items.length === 0 && (
        <p className="px-4 py-6 text-sm text-muted-foreground sm:px-5">
          {checking ? "Checking…" : emptyText}
        </p>
      )}
      {footer}
    </Panel>
  );
}
