"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Flag, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { MAX_TEXT_LENGTH } from "@/lib/validation/input-limits";
import {
  reviewReplyRequest,
  reviewReplyUrl,
  reviewReportRequest,
} from "@/lib/digital-products/review-requests";

async function failure(res: Response, fallback: string): Promise<string> {
  return errorMessageFromBody(await res.json().catch(() => null), fallback);
}

/** What a successful seller write changed on the review: its reply text, or that it is reported. */
export type SellerReviewChange = { reply: string | null } | { reported: true };

/** The product manager's reply and report for one review on the product page. */
export function SellerReviewControls({
  productId,
  reviewId,
  reply,
  replyRemoved,
  reported,
  onChanged,
}: Readonly<{
  productId: string;
  reviewId: string;
  reply: string | null;
  replyRemoved: boolean;
  reported: boolean;
  /** For a row the page's refresh does not re-render, such as one loaded by "Show more". */
  onChanged?: (change: SellerReviewChange) => void;
}>) {
  const router = useRouter();
  const { toast } = useToast();
  const textId = useId();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(reply ?? "");
  const [busy, setBusy] = useState(false);

  const saveReply = async () => {
    setBusy(true);
    try {
      const { url, body } = reviewReplyRequest(productId, reviewId, text);
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        toast({
          title: "Your reply wasn't saved",
          description: await failure(res, "Please try again."),
          variant: "destructive",
        });
        return;
      }
      setEditing(false);
      onChanged?.({ reply: body.body.trim() });
      toast({ title: "Reply saved" });
      router.refresh();
    } catch {
      toast({
        title: "Your reply wasn't saved",
        description: "Please check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const deleteReply = async () => {
    const res = await fetch(reviewReplyUrl(productId, reviewId), {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await failure(res, "Couldn't delete the reply."));
    }
    setText("");
    onChanged?.({ reply: null });
    toast({ title: "Reply deleted" });
    router.refresh();
  };

  const sendReport = async (reason: string) => {
    const { url, body } = reviewReportRequest(productId, reviewId, reason);
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(await failure(res, "Couldn't send the report."));
    }
    onChanged?.({ reported: true });
    toast({ title: "Report sent", description: "Our team will look at it." });
    router.refresh();
  };

  return (
    <div className="space-y-2">
      {editing && (
        <div className="space-y-2">
          <label htmlFor={textId} className="sr-only">
            Your reply
          </label>
          <Textarea
            id={textId}
            value={text}
            rows={3}
            maxLength={MAX_TEXT_LENGTH}
            onChange={(event) => setText(event.target.value)}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy || text.trim() === ""}
              onClick={() => void saveReply()}
            >
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save reply
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {replyRemoved ? (
          <span className="text-xs text-muted-foreground">
            Our team removed your reply.
          </span>
        ) : (
          !editing && (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setEditing(true)}
              >
                {reply ? "Edit reply" : "Reply"}
              </Button>
              {reply && (
                <ConfirmDialog
                  trigger={
                    <Button size="sm" variant="ghost">
                      Delete reply
                    </Button>
                  }
                  title="Delete your reply?"
                  confirmLabel="Delete"
                  tone="destructive"
                  onConfirm={deleteReply}
                />
              )}
            </>
          )
        )}
        {reported ? (
          <span className="text-xs text-muted-foreground">Reported</span>
        ) : (
          <ConfirmDialog
            trigger={
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
              >
                <Flag className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                Report
              </Button>
            }
            title="Report this review"
            description="Tell our team which rule it breaks. Reviews stay up unless they break a rule."
            confirmLabel="Send report"
            requireReason={{
              label: "What's wrong?",
              minLength: 10,
              placeholder: "At least 10 characters",
            }}
            onConfirm={({ reason }) => sendReport(reason ?? "")}
          />
        )}
      </div>
    </div>
  );
}
