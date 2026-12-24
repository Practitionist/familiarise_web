import type { ComponentProps } from "react";

import { orgBillingNotice } from "@/lib/enterprise/availability";

import EnterprisePageLayout from "./EnterprisePageLayout";

/** The shared "For business" layout; the hero also says what is not open yet, beside the claim it qualifies. */
export default function EnterprisePage({
  hero,
  ...props
}: Readonly<ComponentProps<typeof EnterprisePageLayout>>) {
  const subtitle = [hero.subtitle, orgBillingNotice].filter(Boolean).join(" ");
  return <EnterprisePageLayout {...props} hero={{ ...hero, subtitle }} />;
}
