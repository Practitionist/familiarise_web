import Link from "next/link";

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { listPublicDigitalProducts } from "@/lib/data/digital-products-public";
import { getCuratedPrograms } from "@/lib/data/explore-programs";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { programFacts } from "@/lib/explore/program-facts";
import { parseProductsQuery } from "@/lib/explore/products-query";

import { TextLink } from "./CtaLink";
import { Section, SHELF } from "./Section";
import type { Cta } from "./types";

const SHOWN = 6;
const MINIMUM = 3;

interface Listing {
  href: string;
  title: string;
  detail: string;
  pricePaise: number;
}

/** Real listings, or nothing: an empty shelf is worse than none. */
function ListingCards({
  title,
  items,
  cta,
}: Readonly<{ title: string; items: Listing[]; cta: Cta }>) {
  if (items.length < MINIMUM) return null;
  return (
    <Section title={title}>
      <div className={SHELF}>
        {items.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="flex min-h-[13.75rem] snap-center flex-col gap-2 rounded-[20px] bg-page-soft p-7 transition-shadow hover:shadow-lg focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep"
          >
            <h3 className="line-clamp-3 font-headline text-[1.75rem] font-extrabold leading-[1.1] tracking-[-0.03em]">
              {item.title}
            </h3>
            <p>{item.detail}</p>
            <p className="mt-auto whitespace-nowrap text-2xl font-bold">
              {item.pricePaise === 0 ? (
                "Free"
              ) : (
                <BuyerPrice paise={item.pricePaise} />
              )}
            </p>
          </Link>
        ))}
      </div>
      <TextLink cta={cta} className="mt-8 inline-block" />
    </Section>
  );
}

export async function ProgramListings({
  type,
  title,
  cta,
}: Readonly<{ type: "class" | "webinar"; title: string; cta: Cta }>) {
  const programs = await withBuildTimeRetry(() =>
    getCuratedPrograms(type, "newest", SHOWN),
  );
  const segment = type === "class" ? "classes" : "webinars";
  const items = programs.map((program) => ({
    href: `/explore/programs/plans/${segment}/${program.id}`,
    title: program.title,
    detail: programFacts(program, new Date()).facts.join(" · "),
    pricePaise: program.pricePaise,
  }));
  return <ListingCards title={title} items={items} cta={cta} />;
}

export async function ProductListings({
  title,
  cta,
}: Readonly<{ title: string; cta: Cta }>) {
  const page = await withBuildTimeRetry(() =>
    listPublicDigitalProducts(parseProductsQuery({})),
  );
  const items = page.items.slice(0, SHOWN).map((product) => ({
    href: `/explore/products/${product.slug}`,
    title: product.title,
    detail: product.subtitle ?? "",
    pricePaise: product.pricePaise,
  }));
  return <ListingCards title={title} items={items} cta={cta} />;
}
