import Link from "next/link";

import { cn } from "@/utils/tailwind";

import { ENTERPRISE_FEATURES } from "./data";
import { BUTTON, FOCUS_LIGHT, H2, SILVER } from "./ui";

/** The path for a visitor who arrives on behalf of an organisation. */
export function EnterpriseSection({
  orgBillingOpen,
  hostOrgsOpen,
}: Readonly<{ orgBillingOpen: boolean; hostOrgsOpen: boolean }>) {
  const features = ENTERPRISE_FEATURES.filter(
    (feature) =>
      (hostOrgsOpen || !feature.needsHostOrgs) &&
      (orgBillingOpen || !feature.needsOrgBilling),
  );

  return (
    <section
      aria-labelledby="teams"
      className="relative isolate overflow-hidden bg-black px-4 py-[clamp(3.5rem,6vw,6.25rem)] text-white md:px-8 xl:px-12"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(#ffffff38_1px,transparent_1.5px)] bg-[length:24px_24px] [mask-image:radial-gradient(ellipse_75%_65%_at_50%_35%,#000_30%,transparent_80%)]"
      />
      <h2
        id="teams"
        className={cn(H2, "md:text-[clamp(2.125rem,4.4vw,6.75rem)]")}
      >
        For <span className={SILVER}>teams</span>
      </h2>
      <p className="mt-[22px] max-w-[34em] text-[#c4c4cc] md:text-[clamp(1.0625rem,1.2vw,1.75rem)]">
        Create an organisation and invite your first teammates.
        {!orgBillingOpen &&
          " Company billing opens soon, and members pay for themselves until then."}
      </p>
      <ul className="mt-[22px]">
        {features.map((feature) => (
          <li
            key={feature.title}
            className="border-t border-[#38383f] py-[clamp(1rem,1.6vw,2.125rem)]"
          >
            <h3 className="font-bold md:text-[clamp(1.25rem,1.3vw,1.875rem)]">
              {feature.title}
            </h3>
            <p className="mt-1 max-w-[34em] text-[clamp(0.9375rem,0.95vw,1.3125rem)] text-[#c4c4cc]">
              {feature.description}
              {feature.soon && !orgBillingOpen && " Opens soon."}
            </p>
          </li>
        ))}
      </ul>
      <div className="mt-[22px] flex flex-wrap gap-3">
        <Link
          href="/enterprise"
          className={cn(
            BUTTON,
            FOCUS_LIGHT,
            "border-white bg-white text-[#111]",
          )}
        >
          See how it works for teams
        </Link>
        <Link
          href="/explore/enterprise/organisations"
          className={cn(BUTTON, FOCUS_LIGHT, "border-white/40")}
        >
          Browse colleges and academies
        </Link>
      </div>
    </section>
  );
}
