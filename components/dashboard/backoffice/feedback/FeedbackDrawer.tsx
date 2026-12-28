"use client";

import type { PlatformFeedbackStatus } from "@prisma/client";
import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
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
import {
  feedbackStateOf,
  type FeedbackState,
} from "@/lib/backoffice/feedback-states";
import type { PlatformFeedback } from "@/lib/backoffice/people-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import { PLATFORM_FEEDBACK_CATEGORY_LABEL } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";

export type FeedbackAction = "seen" | "done" | "reopen";

/** What each action writes, its button, and what the operator is told once it lands. */
export const FEEDBACK_ACTIONS: Record<
  FeedbackAction,
  { status: PlatformFeedbackStatus; label: string; done: string }
> = {
  seen: { status: "ACKNOWLEDGED", label: "Mark seen", done: "Marked as seen" },
  done: { status: "RESOLVED", label: "Mark done", done: "Marked as done" },
  reopen: { status: "PENDING", label: "Open again", done: "Open again" },
};

/** The actions a feedback takes in each state, the first being the one its row shows. */
export const ACTIONS_IN_STATE: Record<
  FeedbackState,
  readonly FeedbackAction[]
> = {
  new: ["seen", "done"],
  seen: ["done"],
  done: ["reopen"],
};

/** One feedback in full, with what can be done about it. */
export function FeedbackDrawer({
  feedback,
  busy,
  onAction,
  onOpenCase,
  onClose,
}: Readonly<{
  feedback: PlatformFeedback;
  busy: boolean;
  onAction: (action: FeedbackAction) => void;
  onOpenCase: () => void;
  onClose: () => void;
}>) {
  const { basePath, can } = useBackofficeCapability();
  const name = formatPerson(feedback.user).primary;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 border-b border-border px-5 py-4 text-left">
          <SheetTitle className="break-words pr-6">{feedback.title}</SheetTitle>
          <SheetDescription>
            From {name}, <OperatorTime value={feedback.createdAt} />
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1">
          <p className="whitespace-pre-wrap break-words px-4 py-4 text-sm sm:px-5">
            {feedback.description}
          </p>
          <div className="border-t border-border">
            <Lines
              items={[
                [
                  "From",
                  can("users.read") ? (
                    <Link
                      key="user"
                      href={`${basePath}/users/${encodeURIComponent(feedback.user.id)}`}
                      className="font-medium underline underline-offset-4"
                    >
                      {name}
                    </Link>
                  ) : (
                    name
                  ),
                  feedback.user.email,
                ],
                ["About", PLATFORM_FEEDBACK_CATEGORY_LABEL[feedback.category]],
                [
                  "Rating",
                  feedback.rating === null
                    ? "None given"
                    : `${feedback.rating} out of 5`,
                ],
              ]}
            />
          </div>
        </div>
        <SheetFooter className="sticky bottom-0 bg-background flex-row flex-wrap gap-2 border-t border-border px-5 py-3 sm:space-x-0">
          {can("tickets.manage") && (
            <Button variant="outline" className="min-h-10" onClick={onOpenCase}>
              Write to them
            </Button>
          )}
          {ACTIONS_IN_STATE[feedbackStateOf(feedback.status)].map((action) => (
            <Button
              key={action}
              variant="outline"
              className="min-h-10"
              disabled={busy}
              onClick={() => onAction(action)}
            >
              {FEEDBACK_ACTIONS[action].label}
            </Button>
          ))}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
