import type { ComponentProps } from "react";

import { orgBillingNotice } from "@/lib/enterprise/availability";

import EnterprisePageLayout from "./EnterprisePageLayout";

/** The shared "For business" layout, with whatever is not open yet stated under the hero. */
export default function EnterprisePage(
  props: Readonly<Omit<ComponentProps<typeof EnterprisePageLayout>, "notice">>,
) {
  return <EnterprisePageLayout {...props} notice={orgBillingNotice} />;
}
