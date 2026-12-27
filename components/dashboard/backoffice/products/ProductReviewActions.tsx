"use client";

import { useRouter } from "next/navigation";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  staffReviewRequest,
  type StaffReviewDoor,
} from "@/lib/digital-products/review-requests";

const DOORS: Record<
  StaffReviewDoor,
  { label: string; title: string; description: string; done: string }
> = {
  remove: {
    label: "Remove",
    title: "Remove this review?",
    description:
      "It leaves the product page and the product's rating. Its open report is marked resolved.",
    done: "Review removed",
  },
  "dismiss-report": {
    label: "Dismiss report",
    title: "Dismiss the seller's report?",
    description: "The review stays as it is.",
    done: "Report dismissed",
  },
  "remove-reply": {
    label: "Remove reply",
    title: "Remove the seller's reply?",
    description:
      "The review stays; the reply is hidden and the seller cannot write another.",
    done: "Reply removed",
  },
};

/** The staff doors a review's state allows, each behind a confirm that asks why. */
export function ProductReviewActions({
  review,
}: Readonly<{
  review: {
    id: string;
    removed: boolean;
    openReport: boolean;
    liveReply: boolean;
  };
}>) {
  const { toast } = useToast();
  const router = useRouter();
  const doors: StaffReviewDoor[] = [
    ...(review.removed ? [] : (["remove"] as const)),
    ...(review.openReport ? (["dismiss-report"] as const) : []),
    ...(review.liveReply ? (["remove-reply"] as const) : []),
  ];
  if (doors.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {doors.map((door) => (
        <ConfirmDialog
          key={door}
          trigger={
            <Button
              className="min-h-10"
              variant={door === "remove" ? "destructive" : "outline"}
            >
              {DOORS[door].label}
            </Button>
          }
          title={DOORS[door].title}
          description={DOORS[door].description}
          confirmLabel={DOORS[door].label}
          tone={door === "remove" ? "destructive" : "default"}
          requireReason={{ label: "Reason (kept in the activity log)" }}
          onConfirm={async ({ reason }) => {
            const { url, body } = staffReviewRequest(
              review.id,
              door,
              reason ?? "",
            );
            await callOpsDoor(url, body);
            toast({ title: DOORS[door].done });
            router.refresh();
          }}
        />
      ))}
    </div>
  );
}
