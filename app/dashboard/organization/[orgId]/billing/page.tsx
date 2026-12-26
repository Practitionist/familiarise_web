import { redirect } from "next/navigation";
import { z } from "zod";

import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  getOrgReceivables,
  ORG_RECEIVABLES_PAGE_SIZE,
  type OrgReceivablesPayload,
} from "@/lib/data/org-receivables";
import { idSchema } from "@/schemas/common/id";

import { BillingPageClient } from "./BillingPageClient";

const Search = z.object({
  /** An invoice link from before each invoice had its own page. */
  invoice: idSchema.optional().catch(undefined),
  tab: z.string().optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1),
});

export default async function OrgBillingPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId } = await params;
  const { invoice, tab, page } = Search.parse(await searchParams);
  if (invoice) {
    redirect(`/dashboard/organization/${orgId}/billing/invoices/${invoice}`);
  }

  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
    canSponsor: true,
  });
  if (access.error) {
    redirect(`/dashboard/organization/${orgId}/home`);
  }
  const receivables: OrgReceivablesPayload | null = await getOrgReceivables(
    orgId,
    access.member.role,
    ORG_RECEIVABLES_PAGE_SIZE,
    tab === "usage" ? page : 1,
  );

  return <BillingPageClient orgId={orgId} receivables={receivables} />;
}
