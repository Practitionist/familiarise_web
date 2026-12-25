import Link from "next/link";
import { Fragment } from "react";

import { FOCUS_LIGHT } from "@/components/explore/details/styles";
import { publicBreadcrumbItems } from "@/components/explore/PublicBreadcrumb";

/** The breadcrumb inside a plan page's dark opening. */
export function PlanCrumb({
  plan,
}: Readonly<{
  plan: {
    title: string;
    expertProfile: { id: string; user: { name: string | null } } | null;
  };
}>) {
  const { expertProfile } = plan;
  const items = publicBreadcrumbItems(
    expertProfile
      ? { id: expertProfile.id, name: expertProfile.user.name }
      : null,
    plan.title,
  );
  return (
    <nav aria-label="Breadcrumb" className="min-w-0 text-sm">
      <ol className="flex min-w-0 flex-wrap items-center gap-x-2.5">
        {items.map((item, index) => (
          <Fragment key={`${index}-${item.label}`}>
            {index > 0 && <li aria-hidden="true">/</li>}
            <li
              aria-current={index === items.length - 1 ? "page" : undefined}
              className="min-w-0 max-w-full truncate"
            >
              {item.href ? (
                <Link
                  href={item.href}
                  className={`inline-flex min-h-11 min-w-11 items-center underline underline-offset-4 ${FOCUS_LIGHT}`}
                >
                  {item.label}
                </Link>
              ) : (
                item.label
              )}
            </li>
          </Fragment>
        ))}
      </ol>
    </nav>
  );
}
