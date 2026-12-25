import Link from "next/link";
import {
  CalendarClock,
  CalendarPlus,
  CircleAlert,
  CreditCard,
  FileText,
  Handshake,
  Inbox,
  Landmark,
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
  "pending-payments": CreditCard,
};

/** Everything blocked on the viewer, one row and one button each. */
export function NeedsList({
  items,
  emptyText,
  incomplete = false,
}: Readonly<{
  items: ActionItem[];
  /** Said when nothing is waiting. */
  emptyText: string;
  /** Part of the list could not be read, so an empty list proves nothing. */
  incomplete?: boolean;
}>) {
  return (
    <Panel title="Needs you" count={items.length || undefined}>
      {items.length > 0 && (
        <PanelRows>
          {items.map((item) => {
            const Icon = ICONS[item.key.split(":")[0]] ?? CircleAlert;
            return (
              <PanelRow
                key={item.key}
                // The button stays on the title's line at phone width.
                className="flex-nowrap"
                leading={
                  <Icon
                    className="h-[18px] w-[18px] text-muted-foreground"
                    aria-hidden
                  />
                }
                title={item.title}
                detail={item.body}
                actions={
                  <Button asChild variant="outline" className="min-h-10">
                    <Link
                      href={item.ctaHref}
                      aria-label={`${item.ctaLabel}: ${item.title}`}
                    >
                      {item.ctaLabel}
                    </Link>
                  </Button>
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
          {emptyText}
        </p>
      )}
    </Panel>
  );
}
