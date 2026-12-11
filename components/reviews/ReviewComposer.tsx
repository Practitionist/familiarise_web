"use client";

/**
 * #705 — the ONE public-review form.
 *
 * Shared by the expert's profile and the booking's detail page. It exists
 * as its own component because the alternative is three copies drifting apart,
 * and this form carries constraints that must not drift: everyone is asked
 * identically after every held session, with no sentiment gate and no
 * incentive. The FTC preamble is explicit that soliciting only the customers
 * you believe are happy is not a "generalized solicitation", and the programme
 * that tested incentives found incentivised reviews MORE negative with no
 * revenue effect.
 *
 * A review is about the CONSULTANT — one per person, editable. The session is
 * provenance: it proves the review is genuine and it is what granted access to
 * this form.
 */

import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RatingCause } from "@prisma/client";
import { Star } from "lucide-react";
import * as z from "zod";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { throwSupportError } from "@/lib/support/error-copy";

import { RatingCauseSelector } from "./RatingCauseSelector";

/** The part of the review route's reply this form reads. */
const ReviewSavedSchema = z.object({ profileIsPublic: z.boolean() });

/** The cause only counts for a rating of 3 or less. */
const effectiveCause = (
  rating: number,
  cause: RatingCause | null | undefined,
) => (rating > 3 ? null : (cause ?? null));

export interface ExistingReview {
  id: string;
  rating: number;
  reviewDescription: string | null;
  isAnonymous?: boolean;
  ratingCause?: RatingCause | null;
}

export function ReviewComposer({
  appointmentId,
  consultantName,
  contextLine,
  existing,
  profileIsPublic,
  invalidateKeys,
  onSaved,
  compact = false,
}: Readonly<{
  /** The session that grants eligibility — provenance, not subject. */
  appointmentId: string;
  consultantName: string | null;
  /** Small line under the heading, e.g. the session title. */
  contextLine?: string;
  existing: ExistingReview | null;
  /** Whether the expert's public profile is served; the line under the heading follows it. */
  profileIsPublic: boolean;
  /** Query keys to refresh once the write lands. */
  invalidateKeys: readonly (readonly unknown[])[];
  onSaved?: () => void;
  compact?: boolean;
}>) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [rating, setRating] = useState(0);
  const [hover, setHover] = useState(0);
  const [text, setText] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [ratingCause, setRatingCause] = useState<RatingCause | null>(null);

  const seededFor = useRef<string | null>(null);
  const seedKey = existing?.id ?? `none:${appointmentId}`;
  useEffect(() => {
    if (seededFor.current === seedKey) return;
    seededFor.current = seedKey;
    setRating(existing?.rating ?? 0);
    setText(existing?.reviewDescription ?? "");
    setAnonymous(existing?.isAnonymous ?? false);
    setRatingCause(existing?.ratingCause ?? null);
  }, [seedKey, existing]);

  // An edit sends nothing until it differs from the saved review.
  const unchanged = existing
    ? rating === existing.rating &&
      (text.trim() || null) === (existing.reviewDescription?.trim() || null) &&
      anonymous === (existing.isAnonymous ?? false) &&
      effectiveCause(rating, ratingCause) ===
        effectiveCause(existing.rating, existing.ratingCause)
    : false;

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        rating,
        reviewDescription: text.trim() || null,
        isAnonymous: anonymous,
        ratingCause: effectiveCause(rating, ratingCause),
      };
      const res = await fetch(`/api/user/reviews`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, appointmentId }),
      });
      if (!res.ok) await throwSupportError(res, "review save");
      return ReviewSavedSchema.parse(await res.json());
    },
    onSuccess: async ({ profileIsPublic }) => {
      const name = consultantName ?? "the expert";
      toast({
        title: existing ? "Review updated" : "Thanks for your review",
        // An unverified expert's public profile is not served yet.
        description: profileIsPublic
          ? `It appears on ${name}'s profile.`
          : `Saved. It will appear on ${name}'s public profile once that profile is live.`,
      });
      // AWAITED: until this resolves `existing` is still null and the button
      // still reads "Post review", so a second press would POST again and take
      // a 409 off the one-review-per-consultant unique. `isPending` stays true
      // for the duration, which is what keeps the button disabled.
      await Promise.all(
        invalidateKeys.map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
      onSaved?.();
    },
    onError: (e: unknown) => {
      toast({
        title: "Review",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      });
    },
  });

  return (
    <div>
      {/* Verb-led so it reads as a form and never as a posted review. */}
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-medium text-foreground">
          {existing ? "Edit your review of " : "Write a review of "}
          {consultantName ?? "this expert"}
        </h4>
        <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
          Public
        </span>
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {contextLine ? `${contextLine} · ` : ""}
        {profileIsPublic
          ? "It appears on their profile with the date."
          : "It will appear on their profile once it is live."}{" "}
        One review per expert; you can edit it after a later session.
      </p>

      <div className="mt-3 flex items-center gap-1">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            // Every star is the same size and the same affordance. Making the
            // high ones easier to press is a named dark pattern under the CCPA
            // 2023 guidelines, and it is how a rating stops being data.
            onClick={() => {
              setRating(n);
              if (n > 3) setRatingCause(null);
            }}
            onMouseEnter={() => setHover(n)}
            onMouseLeave={() => setHover(0)}
            aria-label={`${n} star${n === 1 ? "" : "s"}`}
            aria-pressed={rating === n}
            className="rounded p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Star
              className={
                (compact ? "h-5 w-5 " : "h-6 w-6 ") +
                ((hover || rating) >= n
                  ? "fill-foreground text-foreground"
                  : "text-muted-foreground")
              }
            />
          </button>
        ))}
      </div>

      {rating > 0 && rating <= 3 && (
        <RatingCauseSelector
          value={ratingCause}
          onChange={setRatingCause}
          className="mt-2.5"
        />
      )}

      <Textarea
        className="mt-3"
        rows={compact ? 2 : 3}
        maxLength={2000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What was useful, and what could have been better? (optional)"
      />

      <label className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={anonymous}
          onChange={(e) => setAnonymous(e.target.checked)}
        />
        {/* Authenticity never depended on the name: the review is welded to a
            paid, attended session either way. Hiding it buys candour from
            someone who may want to book this person again. */}
        <span>
          Post as <strong>Verified client</strong> instead of my name
        </span>
      </label>

      <div className="mt-3 flex items-center gap-2">
        <Button
          size="sm"
          disabled={rating === 0 || save.isPending || unchanged}
          onClick={() => save.mutate()}
        >
          {existing ? "Update review" : "Post review"}
        </Button>
        {/* No confirm-shaming on a low rating: "are you sure you only want to
            give 3 stars?" is a named dark pattern, and it manufactures the
            J-shape it pretends to measure. */}
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {unchanged ? "Saved" : "You can edit this later."}
        </span>
      </div>
    </div>
  );
}
