import { z } from "zod";

/** Messages a presenter wrote while presenters could reply on a case keep this marker; they still show as the presenter's. */
const PresenterMessageMetadataSchema = z.object({
  actorKind: z.literal("PRESENTER"),
});

export function isPresenterAuthoredMessage(metadata: unknown): boolean {
  return PresenterMessageMetadataSchema.safeParse(metadata).success;
}
