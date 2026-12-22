/** The public review list's query, the page it answers, and the card fields a client reads from it. */
import { z } from "zod";
import { reviewCursorSchema } from "@/lib/data/review-cursor";
import { idSchema } from "@/schemas/common/id";

/** `GET /api/user/reviews` query keys besides `rating`; bounded so junk values cannot mint CDN entries. */
export const publicReviewsQuerySchema = z
  .object({
    consultantId: idSchema.nullable(),
    webinarPlanId: idSchema.nullable(),
    classPlanId: idSchema.nullable(),
    search: z.string().max(120).nullable(),
    cursor: z
      .string()
      .nullable()
      .refine((c) => c === null || reviewCursorSchema.safeParse(c).success),
  })
  // One plan per list: each plan is gated on its own.
  .refine((q) => !(q.webinarPlanId && q.classPlanId));

/** What a public review card renders; the server sends more, never less. */
export const publicReviewCardSchema = z.object({
  id: z.string(),
  rating: z.number(),
  reviewDescription: z.string().nullable(),
  createdAt: z.coerce.date(),
  editedAt: z.coerce.date().nullable(),
  notCounted: z.boolean().optional(),
  engagement: z.enum(["FREE", "REFUNDED"]).nullable(),
  replyBody: z.string().nullable().optional(),
  repliedAt: z.coerce.date().nullable().optional(),
  learnerProfile: z.object({ user: z.object({ name: z.string() }) }).nullable(),
  expertProfile: z
    .object({ user: z.object({ name: z.string().nullable() }) })
    .nullable()
    .optional(),
});
export type PublicReviewCard = z.infer<typeof publicReviewCardSchema>;

export const publicReviewsPageResponseSchema = z.object({
  data: z.array(publicReviewCardSchema),
  nextCursor: z.string().nullable(),
});

/** Whose reviews a list shows: an expert's, or one class or webinar plan's across its runs. */
export type PublicReviewsSource =
  | { consultantId: string }
  | { webinarPlanId: string }
  | { classPlanId: string };

/** The list's next page of reviews after `cursor`. */
export function publicReviewsPageUrl(
  source: PublicReviewsSource,
  cursor: string,
) {
  return `/api/user/reviews?${new URLSearchParams({ ...source, cursor })}`;
}
