/**
 * The back-office product list's views and response body, shared by the route
 * that builds it and the Products tab that parses it. Client-safe: no Prisma
 * client, only its enums.
 */

import { DigitalProductCategory, DigitalProductStatus } from "@prisma/client";
import { z } from "zod";

/** `reported` is the queue the Moderation badge counts, and so the default. */
export const PRODUCT_VIEWS = [
  "reported",
  "reviewReported",
  "takenDown",
  "all",
] as const;
export type ProductView = (typeof PRODUCT_VIEWS)[number];
export const DEFAULT_PRODUCT_VIEW: ProductView = "reported";

const instant = z
  .union([z.string(), z.date()])
  .transform((v) => (typeof v === "string" ? v : v.toISOString()));

const person = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  email: z.string().nullish(),
});

export const backofficeProductRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  owner: person.nullable(),
  organizationName: z.string().nullable(),
  category: z.nativeEnum(DigitalProductCategory),
  pricePaise: z.number(),
  status: z.nativeEnum(DigitalProductStatus),
  takenDownAt: instant.nullable(),
  fileCount: z.number(),
  totalBytes: z.number(),
  videoSeconds: z.number().nullable(),
  purchases: z.number(),
  openReports: z.number(),
  oldestOpenReportAt: instant.nullable(),
});
export type BackofficeProductRow = z.infer<typeof backofficeProductRowSchema>;

export const backofficeProductsPageSchema = z.object({
  rows: z.array(backofficeProductRowSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});
/** What the route builds: instants may still be Dates. */
export type BackofficeProductsPageInput = z.input<
  typeof backofficeProductsPageSchema
>;
