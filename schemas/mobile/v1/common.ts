import { z } from "zod";
import { idSchema } from "@/schemas/common/id";

/** An instant in UTC, always with `Z`. */
export const Instant = z.iso.datetime({ offset: false });

export const Id = idSchema;

/** The body of every answer of `/api/mobile/v1` that is not 2xx. */
export const ErrorResponse = z.strictObject({
  error: z.strictObject({
    code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    message: z.string().min(1),
    fields: z.record(z.string(), z.array(z.string())).optional(),
  }),
  requestId: Id,
});

const PAGE_DEFAULT = 20;
const PAGE_MAX = 50;

/** `?limit` of every list. A cursor is an id, and a malformed one is `INVALID_ID`. */
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
});
