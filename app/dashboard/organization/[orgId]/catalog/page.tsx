import { redirect } from "next/navigation";
import { z } from "zod";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { withQuery } from "@/lib/navigation/with-query";

import { readOrgExperts } from "./offerings-access";
import { OfferingsList } from "./OfferingsList";

/** The page's tabs before each type became a choice in one list. */
const EARLIER_TABS = {
  webinars: "webinar",
  classes: "class",
  consultations: "consultation",
  mentorships: "mentorship",
  products: "product",
} as const;

const Search = z.object({
  tab: z
    .enum([
      "webinars",
      "classes",
      "consultations",
      "mentorships",
      "products",
      "materials",
    ])
    .optional()
    .catch(undefined),
  planId: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
});

/**
 * Offerings: what this organisation owns and sells. Programs is the other side,
 * what it pays for. A one-to-one plan belongs to its expert, so it is listed
 * here only where the organisation owns one, and never added from here.
 */
export default async function OrgOfferingsPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error) redirect(`/dashboard/organization/${orgId}/home`);

  const { tab, planId, status } = Search.parse(await searchParams);
  const base = `/dashboard/organization/${orgId}/catalog`;
  if (tab === "materials") {
    redirect(withQuery(`${base}/files`, { planId }));
  }
  if (tab) redirect(withQuery(base, { type: EARLIER_TABS[tab], status }));

  const experts = await readOrgExperts(orgId);
  return (
    <OfferingsList
      orgId={orgId}
      hasExperts={experts.length > 0}
      sellsProducts={isHostOrgsEnabled()}
    />
  );
}
