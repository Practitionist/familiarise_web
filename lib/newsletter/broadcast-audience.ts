import { NewsletterMailingListMemberSource } from "@prisma/client";
import { z } from "zod";

export const BROADCAST_ROLES = ["LEARNER", "EXPERT", "NO_ACCOUNT"] as const;

/** Every filter narrows the confirmed list; tags match any of the given ones. */
export const broadcastAudienceSchema = z
  .object({
    sources: z
      .array(z.nativeEnum(NewsletterMailingListMemberSource))
      .max(10)
      .optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    role: z.enum(BROADCAST_ROLES).optional(),
  })
  .strict();

export type BroadcastAudience = z.infer<typeof broadcastAudienceSchema>;

/** The sendable count a send may quote: only from a settled, successful preview of the current filters. */
export function settledSendable(preview: {
  data?: { sendable: number };
  isPlaceholderData: boolean;
  isFetching: boolean;
  isError: boolean;
}): number | null {
  if (preview.isPlaceholderData || preview.isFetching || preview.isError) {
    return null;
  }
  return preview.data?.sendable ?? null;
}
