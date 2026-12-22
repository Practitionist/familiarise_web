/** The keyset cursor of a newest-first review list: `<epoch ms>~<review id>`. */
import { z } from "zod";
import { isId } from "@/schemas/common/id";

/** Where the page after `last` starts; review timestamps are millisecond-precise, so the cursor is exact. */
export function formatReviewCursor(last: { createdAt: Date; id: string }) {
  return `${last.createdAt.getTime()}~${last.id}`;
}

export const reviewCursorSchema = z
  .string()
  .max(200)
  .regex(/^\d{1,15}~[^~\s]{1,100}$/)
  .transform((cursor) => {
    const [ms, id] = cursor.split("~");
    return { ms: Number(ms), id };
  })
  .refine(({ id }) => isId(id));

export type ReviewCursor = z.output<typeof reviewCursorSchema>;
