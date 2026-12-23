import { z } from "zod";

import { BLOG_AUTHORS, type AuthorId } from "./authors";
import { CATEGORY_IDS, isSubcategoryOf } from "./categories";

const text = z.string().trim().min(1);

function isAuthorId(value: string): value is AuthorId {
  return Object.hasOwn(BLOG_AUTHORS, value);
}

export const articleHeaderSchema = z
  .strictObject({
    title: text,
    description: text,
    date: z.iso.date(),
    updated: z.iso.date().optional(),
    author: z.string().refine(isAuthorId, "is not in lib/blog/authors.ts"),
    category: z.enum(CATEGORY_IDS),
    subcategory: text,
    tags: z.array(text).min(1),
    cover: z.strictObject({ src: text, alt: text }).optional(),
    draft: z.boolean(),
  })
  .refine((header) => !header.updated || header.updated >= header.date, {
    message: "must not be before date",
    path: ["updated"],
  })
  .refine(isSubcategoryOf, {
    message: "is not in this category in lib/blog/categories.ts",
    path: ["subcategory"],
  });

export type ArticleHeader = z.infer<typeof articleHeaderSchema>;
