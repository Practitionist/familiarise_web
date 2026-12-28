import Link from "next/link";

import { Lines } from "@/components/dashboard/backoffice/record-parts";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  ROW_ACTIONS,
  actionsFor,
  type MemberRow,
  type RowAction,
} from "./team-row-actions";

const LINK = "font-medium underline underline-offset-4";

/**
 * The inbox has no assignee filter: the viewer's own count opens Mine, which
 * lists exactly those cases, and anyone else's opens All.
 */
export function openCasesHref(
  basePath: string,
  row: MemberRow,
  viewerId: string,
): string {
  return `${basePath}/support?view=${row.id === viewerId ? "mine" : "all"}`;
}

/** The activity log filtered to one operator from the day the count starts. */
export function recentActionsHref(
  basePath: string,
  row: MemberRow,
  actionsSince: string,
): string {
  const params = new URLSearchParams({
    actorUserId: row.id,
    since: actionsSince,
  });
  return `${basePath}/money/audit?${params}`;
}

/** One colleague: what they may do, what they are working on, and what an admin can do about them. */
export function MemberDrawer({
  row,
  basePath,
  viewerId,
  actionsSince,
  onAction,
  onClose,
}: Readonly<{
  row: MemberRow;
  basePath: string;
  viewerId: string;
  /** The India day the action count starts from, as the activity log's `since`. */
  actionsSince: string;
  /** Set for a viewer who may act on a colleague. */
  onAction?: (action: RowAction) => void;
  onClose: () => void;
}>) {
  const actions = onAction ? actionsFor(row, viewerId) : [];
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 border-b border-border px-5 py-4 text-left">
          <SheetTitle>
            {row.name ?? row.email}
            {row.id === viewerId && " (you)"}
          </SheetTitle>
          <SheetDescription>{row.email}</SheetDescription>
        </SheetHeader>
        <div className="flex-1">
          <Lines
            items={[
              ["Role", userRoleLabel(row.role)],
              ["Can sign in", row.banned ? "No, suspended" : "Yes"],
              [
                "Two-step sign-in",
                row.twoFactorEnabled ? "On" : "Not set up yet",
              ],
              [
                "Last here",
                <OperatorTime
                  key="seen"
                  value={row.lastActiveAt}
                  fallback="Never"
                />,
              ],
              [
                "Open cases",
                <Link
                  key="cases"
                  href={openCasesHref(basePath, row, viewerId)}
                  className={LINK}
                >
                  {row.openCases}
                </Link>,
              ],
              row.recentActions !== null && [
                "Things done in the last 7 days",
                <Link
                  key="actions"
                  href={recentActionsHref(basePath, row, actionsSince)}
                  className={LINK}
                >
                  {row.recentActions}
                </Link>,
              ],
              [
                "Account",
                <Link
                  key="account"
                  href={`${basePath}/users/${encodeURIComponent(row.id)}`}
                  className={LINK}
                >
                  Open it
                </Link>,
              ],
            ]}
          />
        </div>
        {actions.length > 0 && (
          <SheetFooter className="sticky bottom-0 bg-background flex-row flex-wrap gap-2 border-t border-border px-5 py-3 sm:space-x-0">
            {actions.map((action) => (
              <Button
                key={action}
                variant="outline"
                className="min-h-10"
                onClick={() => onAction?.(action)}
              >
                {ROW_ACTIONS[action].label}
              </Button>
            ))}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
