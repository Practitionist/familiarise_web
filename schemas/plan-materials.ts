import * as z from "zod";

import {
  MaterialScopeSchema,
  WHOLE_OFFERING_MATERIAL_LIMIT,
} from "@/lib/plans/material-scope";

/** Request bodies of the plan-material routes (`app/api/plans/shared/materials-handler.ts`). */

/** An uploaded object as the browser describes it. */
export const MaterialFileSchema = z.object({
  storagePath: z.string().trim().min(1),
  originalName: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().max(120),
  fileSize: z.number().int().nonnegative(),
});

/** Absent or null: the whole offering. */
const OptionalScope = MaterialScopeSchema.nullish();

export const MaterialCommitSchema = MaterialFileSchema.extend({
  description: z.string().trim().max(500).nullish(),
  scope: OptionalScope,
});

export const MaterialUploadUrlSchema = MaterialFileSchema.omit({
  storagePath: true,
}).extend({ scope: OptionalScope });

/** `scope` absent leaves the scope as it is; null moves the file to the whole offering. */
export const MaterialUpdateSchema = z
  .object({
    originalName: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(500).nullish(),
    scope: OptionalScope,
  })
  .refine(
    (b) =>
      b.originalName !== undefined ||
      b.description !== undefined ||
      b.scope !== undefined,
  );

/** `scope` absent on a replace keeps the file where it is. */
export const MaterialReplaceSchema = MaterialFileSchema.extend({
  scope: OptionalScope,
});

/** One scope's order: the ids must be exactly that scope's materials. */
export const MaterialOrderSchema = z.object({
  orderedIds: z
    .array(z.string().min(1))
    .min(1)
    .max(WHOLE_OFFERING_MATERIAL_LIMIT)
    .refine((ids) => new Set(ids).size === ids.length),
  scope: OptionalScope,
});

/** GET list: an optional scope to narrow to, as query parameters. */
export const MaterialListQuerySchema = z.object({
  sessionOrdinal: z.coerce.number().int().positive().optional(),
  classId: z.string().trim().min(1).optional(),
  webinarId: z.string().trim().min(1).optional(),
});
