/**
 * On-demand purges for the ISR'd public surfaces.
 *
 * The landing page and the two explore directories are prerendered and served
 * from the CDN with revalidate windows measured in minutes to an hour, so a
 * publish is invisible until the window lapses unless the write path says so.
 * These helpers are that "say so".
 *
 * Two mechanisms, because the surfaces are not uniformly cached:
 *  - `revalidateTag` clears the unstable_cache DATA entries (lib/data/home.ts,
 *    lib/data/explore-experts.ts), which are keyed by tag.
 *  - `revalidatePath` clears the rendered HTML in the Full Route Cache. It is
 *    always needed on top of the tag: purging the data alone leaves the already
 *    rendered document in place.
 *
 * The expert and organisation DETAIL pages have no data cache at all — only
 * segment ISR — so for those the path purge is the whole mechanism.
 *
 * Call these AFTER the write commits (never inside a `$transaction` callback: a
 * rollback would leave the cache purged against unchanged data) and only for
 * transitions an anonymous visitor can actually observe. (#932)
 */
import { revalidatePath, revalidateTag } from "next/cache";
import { PUBLIC_PRODUCTS_TAG } from "@/lib/digital-products/constants";

const EXPERTS_DIRECTORY = "/explore/experts";
const ORGANISATIONS_DIRECTORY = "/explore/enterprise/organisations";
const PROGRAMS_DIRECTORY = "/explore/programs";
/** Next data-cache tag of the explore Programs readers (lib/data/explore-programs.ts, the page's level and language facets). */
const PROGRAMS_TAG = "programs";

/**
 * A class or webinar plan, or something its explore card shows, changed: create,
 * edit, publish, visibility, archive, restore, delete, cover image, schedule or
 * accepted co-host. Clears every explore Programs data entry, so those readers
 * can hold long windows. Call after the write commits.
 */
export function purgeProgramSurfaces(): void {
  revalidateTag(PROGRAMS_TAG);
}

export type PlanSurfaceRef = {
  expertProfileId: string | null;
  organizationId: string | null;
};

/**
 * A plan write of any type (consultation, mentorship, webinar or class): clears
 * the Programs tag, the owning experts' pages and the plans' organisations'
 * pages, which cache by path. Pass every plan row the write touched (the old and
 * the new owner of a reassignment). The org slug read runs here, after the
 * commit, and a failed read still purges everything else.
 */
export async function purgePlanSurfaces(
  plans: PlanSurfaceRef | readonly PlanSurfaceRef[],
): Promise<void> {
  purgeProgramSurfaces();
  // The public review strips leave out an organisation-only plan of any type (PUBLIC_REVIEW_WHERE).
  revalidateTag("reviews");
  const list: readonly PlanSurfaceRef[] = Array.isArray(plans)
    ? plans
    : [plans as PlanSurfaceRef];
  for (const id of new Set(list.map((p) => p.expertProfileId))) {
    if (id) revalidatePath(`${EXPERTS_DIRECTORY}/${id}`);
  }
  const orgIds = [
    ...new Set(list.map((p) => p.organizationId).filter(Boolean)),
  ] as string[];
  if (orgIds.length === 0) return;
  // The directory says what each organisation offers and what a call costs.
  revalidatePath(ORGANISATIONS_DIRECTORY);
  // Loaded lazily so the client bundle that imports this module never pulls the database client.
  const orgs = await import("@/lib/prisma")
    .then(({ default: prisma }) =>
      prisma.organization.findMany({
        where: { id: { in: orgIds } },
        select: { slug: true },
      }),
    )
    .catch(() => []);
  for (const { slug } of orgs) {
    revalidatePath(`${ORGANISATIONS_DIRECTORY}/${slug}`);
  }
}

/**
 * An expert entered, left, or changed on the public surfaces — verification
 * flips, profile-content edits, soft/hard delete.
 *
 * `expertProfileId` is the id the public profile route is keyed by; pass it
 * whenever the caller has it so that page is refreshed too rather than waiting
 * out its own window.
 */
export function purgeExpertSurfaces(expertProfileId?: string | null): void {
  // The landing page and the directory both read getCuratedExperts (tag: experts).
  revalidateTag("experts");
  // Product cards carry the creator's name and avatar.
  revalidateTag(PUBLIC_PRODUCTS_TAG);
  // A verification flip shows or hides the expert's programs.
  purgeProgramSurfaces();
  revalidatePath("/");
  revalidatePath(EXPERTS_DIRECTORY);
  revalidatePath(PROGRAMS_DIRECTORY);
  if (expertProfileId) {
    revalidatePath(`${EXPERTS_DIRECTORY}/${expertProfileId}`);
  }
}

/**
 * A review was written, edited, or removed. Reviews are rendered as testimonials
 * on the landing page and the auth side panel, and drive the denormalized
 * `rating` that orders the directory, so both the review tag and the expert
 * surfaces have to go.
 */
export function purgeReviewSurfaces(expertProfileId?: string | null): void {
  revalidateTag("reviews");
  // The sign-in and sign-up side panels show a featured review.
  revalidatePath("/auth/signin");
  revalidatePath("/auth/signup");
  purgeExpertSurfaces(expertProfileId);
}

/**
 * An organisation entered, left, or changed on the public surfaces — isPublic
 * toggle, status move to/from ACTIVE, hosting toggle, soft delete, branding or
 * name edits.
 *
 * Pass every slug the change touches. A slug rename moves the page's URL, so the
 * OLD slug has to be purged as well or its stale document keeps being served
 * under a path that no longer resolves.
 */
export function purgeOrgSurfaces(
  ...slugs: (string | null | undefined)[]
): void {
  revalidatePath(ORGANISATIONS_DIRECTORY);
  // Whether the organisation may sell decides which of its products the marketplace lists.
  revalidateTag(PUBLIC_PRODUCTS_TAG);
  for (const slug of new Set(slugs.filter(Boolean))) {
    revalidatePath(`${ORGANISATIONS_DIRECTORY}/${slug}`);
  }
}

/** A digital product went on or off sale or its live listing changed: its page and its seller's page. */
export function purgeDigitalProductSurfaces(product: {
  expertProfileId: string | null;
  slug: string;
  organization?: { slug: string } | null;
}): void {
  if (product.expertProfileId) {
    revalidatePath(`${EXPERTS_DIRECTORY}/${product.expertProfileId}`);
  } else if (product.organization) {
    revalidatePath(`${ORGANISATIONS_DIRECTORY}/${product.organization.slug}`);
  }
  revalidatePath(`/explore/products/${product.slug}`);
  revalidateTag(PUBLIC_PRODUCTS_TAG);
  revalidatePath("/explore/products");
}
