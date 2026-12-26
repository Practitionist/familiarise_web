import type { Metadata } from "next";
import Link from "next/link";

import { TEXT_LINK } from "@/components/explore/details/styles";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { HelpSearchField } from "./_components/HelpSearchField";
import { StillStuck } from "./_components/StillStuck";

// Next adds `noindex` to a 404 itself; `null` drops the root layout's `index, follow`.
export const metadata: Metadata = {
  title: "Help page not found | Familiarise Help Center",
  robots: null,
};

export default function SupportNotFound() {
  return (
    <Shell palette={PALETTES.petrol}>
      <section className={cn(WRAP, "py-16 md:py-24")}>
        <h1 className={HEADING}>This guide has moved.</h1>
        <p className={cn(LEAD, "mt-4")}>
          Or it never existed. Try a few words, or go back to all the guides.
        </p>
        <form action="/support" role="search" className="mt-7">
          <HelpSearchField name="q" />
        </form>
        <p className="mt-5">
          <Link href="/support" className={TEXT_LINK}>
            See every guide
          </Link>
        </p>
      </section>
      <StillStuck />
    </Shell>
  );
}
