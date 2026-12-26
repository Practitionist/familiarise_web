import { z } from "zod";

/** Each Sell page's `?tab=`; an unknown or missing value opens the first. */
export const SELL_TAB_SCHEMAS = {
  sessions: z.enum(["consultations", "mentorships"]).catch("consultations"),
  programs: z.enum(["webinars", "classes"]).catch("webinars"),
};

/** A Sell page's `?view=`; anything but `grid` is the list. */
export const SellViewSchema = z.enum(["list", "grid"]).catch("list");

export type SellView = z.infer<typeof SellViewSchema>;

export type SellPage = keyof typeof SELL_TAB_SCHEMAS;
export type SessionsTab = z.infer<typeof SELL_TAB_SCHEMAS.sessions>;
export type ProgramsTab = z.infer<typeof SELL_TAB_SCHEMAS.programs>;
export type SellTab = SessionsTab | ProgramsTab;

/** Every kind the "+ New" picker creates; its editor is `offerings/<kind>/…`. */
export const SellableKindSchema = z.enum([
  "consultation",
  "mentorship",
  "webinar",
  "class",
  "digital-product",
]);

export type SellableKind = z.infer<typeof SellableKindSchema>;

/** The Sell page and tab that lists each plan kind. */
const SELL_HOME: Record<
  Exclude<SellableKind, "digital-product">,
  { page: SellPage; tab: SellTab }
> = {
  consultation: { page: "sessions", tab: "consultations" },
  mentorship: { page: "sessions", tab: "mentorships" },
  webinar: { page: "programs", tab: "webinars" },
  class: { page: "programs", tab: "classes" },
};

/** Digital products are listed in Studio, not under Sell. */
const DIGITAL_PRODUCTS_PATH = "products";

const sellPath = (page: SellPage, tab?: SellTab) =>
  tab ? `sell/${page}?tab=${tab}` : `sell/${page}`;

export function sellPageHref(
  expertId: string,
  page: SellPage,
  tab?: SellTab,
): string {
  return `/dashboard/expert/${expertId}/${sellPath(page, tab)}`;
}

/** The list for an `offerings/<kind>` segment, relative to the expert's dashboard. */
export function sellHomePath(segment: string | undefined): string {
  const kind = SellableKindSchema.safeParse(segment);
  if (!kind.success) return sellPath("sessions");
  if (kind.data === "digital-product") return DIGITAL_PRODUCTS_PATH;
  const { page, tab } = SELL_HOME[kind.data];
  return sellPath(page, tab);
}

/** Where an editor returns after a save: the list that shows this kind. */
export function sellHomeHref(expertId: string, kind: SellableKind): string {
  return `/dashboard/expert/${expertId}/${sellHomePath(kind)}`;
}
