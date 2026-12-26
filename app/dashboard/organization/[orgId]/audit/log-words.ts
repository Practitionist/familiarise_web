/** How the Activity log groups and names what happened. */
import type { OrgAuditCategory } from "@prisma/client";

import { humanizeEnum } from "@/lib/ui/tone";

export const ABOUT: {
  value: string;
  label: string;
  categories: OrgAuditCategory[];
}[] = [
  { value: "people", label: "People", categories: ["MEMBER"] },
  { value: "programs", label: "Programs", categories: ["PROGRAM", "CATALOG"] },
  {
    value: "money",
    label: "Money",
    categories: ["CONTRACT", "WALLET", "INVOICE", "PAYOUT"],
  },
  {
    value: "settings",
    label: "Settings",
    categories: ["SETTINGS", "WEBHOOK", "SYSTEM"],
  },
  { value: "data", label: "Data", categories: ["CONSENT"] },
];

export const aboutLabel = (category: OrgAuditCategory) =>
  ABOUT.find((a) => a.categories.includes(category))?.label ?? "Other";

/** `SSO_ENABLED` as "SSO enabled": sentence case, acronyms kept. */
export function actionLabel(action: string): string {
  return humanizeEnum(action)
    .split(" ")
    .map((word, i) =>
      i === 0 || word === word.toUpperCase() ? word : word.toLowerCase(),
    )
    .join(" ");
}
