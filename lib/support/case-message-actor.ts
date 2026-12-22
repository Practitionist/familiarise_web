import { z } from "zod";

/** A stored message carrying this marker shows as the presenter's; nothing writes it now. */
const PresenterMessageMetadataSchema = z.object({
  actorKind: z.literal("PRESENTER"),
});

export function isPresenterAuthoredMessage(metadata: unknown): boolean {
  return PresenterMessageMetadataSchema.safeParse(metadata).success;
}
