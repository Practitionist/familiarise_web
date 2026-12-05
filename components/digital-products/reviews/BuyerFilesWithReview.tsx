"use client";

import { useRef, useState, type ComponentProps } from "react";

import { BuyerFileList } from "@/components/digital-products/BuyerFileList";
import type { BuyerReviewState } from "@/lib/digital-products/review-display";
import { ownReviewUrl } from "@/lib/digital-products/review-requests";
import { ownReviewStateResponseSchema } from "@/schemas/digital-product-reviews";
import { RateProductForm } from "./RateProductForm";

type FileAccess = "play" | "download";

/**
 * When to re-read eligibility after a file access: a play's grant is already recorded when it
 * succeeds; a download is a redirect the server records as the browser follows it.
 */
const RECHECK_AFTER_MS: Record<FileAccess, readonly number[]> = {
  play: [0],
  download: [700, 2_000, 5_000],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A held product's files and its rating form; the first play or download re-reads whether the buyer may rate it. */
export function BuyerFilesWithReview({
  productId,
  files,
  review,
}: Readonly<{
  productId: string;
  /** Null when the files cannot be shown, such as a taken-down product. */
  files: Omit<
    ComponentProps<typeof BuyerFileList>,
    "productId" | "onAccess"
  > | null;
  review: BuyerReviewState | null;
}>) {
  const [unlocked, setUnlocked] = useState(false);
  const checking = useRef(false);
  const locked =
    review !== null && !review.canReview && review.review === null && !unlocked;

  const onAccess = async (access: FileAccess) => {
    if (!locked || checking.current) return;
    checking.current = true;
    try {
      for (const wait of RECHECK_AFTER_MS[access]) {
        await sleep(wait);
        const res = await fetch(ownReviewUrl(productId), { cache: "no-store" });
        if (!res.ok) return;
        const parsed = ownReviewStateResponseSchema.safeParse(await res.json());
        if (!parsed.success) return;
        if (parsed.data.data.canReview) {
          setUnlocked(true);
          return;
        }
      }
    } catch {
      // The form stays as it was; the next visit reads eligibility afresh.
    } finally {
      checking.current = false;
    }
  };

  return (
    <>
      {files && (
        <BuyerFileList
          productId={productId}
          {...files}
          onAccess={(access) => void onAccess(access)}
        />
      )}
      {review && (
        <RateProductForm
          productId={productId}
          review={review.review}
          canReview={review.canReview || unlocked}
        />
      )}
    </>
  );
}
