import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { OUTLINE } from "@/components/explore/details/styles";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { hostOrgsOpen } from "@/lib/enterprise/availability";
import { getOrganisationsPage } from "@/lib/data/explore-organisations";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { DEFAULT_ORGANISATION_FILTERS } from "@/lib/explore/organisation-types";
import { cn } from "@/utils/tailwind";

import { MemberStrip } from "../MemberStrip";
import {
  OrganisationRows,
  OrganisationsOpeningSoon,
} from "../OrganisationRows";
import { OrganisationsList } from "../OrganisationsList";

// Cached for everyone: the read is public and takes no session or query. Writes
// that change the directory purge this path; it is prerendered at build, so a
// failed read fails the build or the request and is never cached as empty.
export const revalidate = 300;

export const metadata: Metadata = {
  title: "Colleges and academies | Familiarise",
  description:
    "See the people at each college and academy on Familiarise, what you can book with them and what a call costs.",
  alternates: { canonical: "/explore/enterprise/organisations" },
};

export default async function ExploreOrganisationsPage() {
  const initial = await withBuildTimeRetry(() =>
    getOrganisationsPage(DEFAULT_ORGANISATION_FILTERS),
  );
  const empty = initial.meta.directoryTotal === 0;

  return (
    <Shell palette={PALETTES.pine}>
      <MemberStrip />
      <header className={cn(WRAP, "pb-7 pt-8")}>
        <h1 className="max-w-[15em] text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
          {empty ? "Colleges and academies" : "Pick a place, then a person"}
        </h1>
        <p className="mt-3 max-w-[40em] text-fluid-lg">
          {empty
            ? "One page for each place, with its people and what you can book."
            : "See who you can talk to at each college and academy, and what it costs."}
        </p>
      </header>

      <section aria-label="Organisations" className={cn(WRAP, "pb-10")}>
        {/* The list reads its filters from the address, so this is what the server sends. */}
        <Suspense
          fallback={
            empty ? (
              <OrganisationsOpeningSoon />
            ) : (
              <OrganisationRows items={initial.data} />
            )
          }
        >
          <OrganisationsList initial={initial} />
        </Suspense>
      </section>

      <section className="border-t-[1.5px] border-page-line">
        <div
          className={cn(
            WRAP,
            "grid items-center gap-x-10 gap-y-4 py-10 md:grid-cols-[minmax(0,1fr)_auto] md:py-14",
          )}
        >
          <div>
            <h2 className="font-headline text-[clamp(1.625rem,2.2vw,2.5rem)] font-extrabold leading-tight tracking-[-0.03em]">
              Do you run a college, an academy or a team?
            </h2>
            <p className="mt-1.5 max-w-[42em] text-zinc-600">
              {hostOrgsOpen
                ? "Create your organisation, invite your experts and list them here. You choose when your page can be seen."
                : "You can create your organisation and invite people today. Listing your own experts opens soon."}
            </p>
          </div>
          <Link href="/enterprise" className={OUTLINE}>
            See how it works
          </Link>
        </div>
      </section>
    </Shell>
  );
}
