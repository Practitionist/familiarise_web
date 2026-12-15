"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Star } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { MAX_TEXT_LENGTH } from "@/lib/validation/input-limits";
import {
  REVIEW_NOT_OPENED_TEXT,
  REVIEW_REMOVED_TEXT,
  type BuyerReviewState,
} from "@/lib/digital-products/review-display";
import {
  ownReviewRequest,
  ownReviewUrl,
} from "@/lib/digital-products/review-requests";
import { cn } from "@/utils/tailwind";

/** The buyer's star rating and optional text for a product they hold. */
export function RateProductForm({
  productId,
  review,
  canReview,
}: Readonly<{ productId: string } & BuyerReviewState>) {
  const router = useRouter();
  const { toast } = useToast();
  const name = useId();
  const textId = useId();
  const formId = useId();
  const [rating, setRating] = useState(review?.rating ?? 0);
  const [text, setText] = useState(review?.body ?? "");
  const [busy, setBusy] = useState(false);

  if (review?.removed) {
    return (
      <p className="text-sm text-muted-foreground">{REVIEW_REMOVED_TEXT}</p>
    );
  }
  if (!canReview) {
    return (
      <p className="text-sm text-muted-foreground">{REVIEW_NOT_OPENED_TEXT}</p>
    );
  }

  const save = async () => {
    setBusy(true);
    try {
      const { url, body } = ownReviewRequest(productId, { rating, body: text });
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        toast({
          title: "Your rating wasn't saved",
          description: errorMessageFromBody(
            await res.json().catch(() => null),
            "Please try again.",
          ),
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Thanks, your rating is saved" });
      router.refresh();
    } catch {
      toast({
        title: "Your rating wasn't saved",
        description: "Please check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const res = await fetch(ownReviewUrl(productId), { method: "DELETE" });
    if (!res.ok) {
      throw new Error(
        errorMessageFromBody(
          await res.json().catch(() => null),
          "Couldn't delete your review. Please try again.",
        ),
      );
    }
    setRating(0);
    setText("");
    toast({ title: "Your review is deleted" });
    router.refresh();
  };

  // The Delete confirmation stays outside the form: its own submit would bubble into this one.
  return (
    <div className="space-y-3">
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset>
          <legend className="text-sm font-medium">Rate this product</legend>
          {/* Native radios: arrow keys move between the stars. */}
          <div className="mt-1 flex gap-1">
            {[1, 2, 3, 4, 5].map((n) => (
              <label
                key={n}
                className="cursor-pointer rounded focus-within:ring-2 focus-within:ring-ring"
              >
                <input
                  type="radio"
                  name={name}
                  value={n}
                  checked={rating === n}
                  onChange={() => setRating(n)}
                  className="sr-only"
                />
                <span className="sr-only">
                  {n} {n === 1 ? "star" : "stars"}
                </span>
                <Star
                  aria-hidden
                  className={cn(
                    "h-6 w-6",
                    n <= rating
                      ? "fill-amber-400 text-amber-400"
                      : "text-muted-foreground/50",
                  )}
                />
              </label>
            ))}
          </div>
        </fieldset>
        <div className="space-y-1">
          <label htmlFor={textId} className="text-sm text-muted-foreground">
            Your review (optional)
          </label>
          <Textarea
            id={textId}
            value={text}
            maxLength={MAX_TEXT_LENGTH}
            rows={3}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
      </form>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          form={formId}
          size="sm"
          disabled={busy || rating === 0}
        >
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Save
        </Button>
        {review && (
          <ConfirmDialog
            trigger={
              <Button type="button" size="sm" variant="outline">
                Delete
              </Button>
            }
            title="Delete your review?"
            description="Your rating and text are removed from the product page."
            confirmLabel="Delete"
            tone="destructive"
            onConfirm={remove}
          />
        )}
      </div>
    </div>
  );
}
