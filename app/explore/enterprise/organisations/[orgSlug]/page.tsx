import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { ProductCardPrice } from "@/components/digital-products/StruckPrice";
import { DetailsFrame } from "@/components/explore/details/DetailsFrame";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { FOCUS, TEXT_LINK } from "@/components/explore/details/styles";
import { ProductCover } from "@/components/explore/ProductCover";
import { PANEL_BUTTON, WarmPanel } from "@/components/explore/WarmPanel";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import {
  getOrganizationDigitalProducts,
  type PublicProductCard,
} from "@/lib/data/digital-products-public";
import { offerLabel } from "@/lib/explore/organisation-types";
import { ORG_DIRECTORY_TYPE_LABEL } from "@/lib/labels/org-labels";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import { cn } from "@/utils/tailwind";

import { OrgLogo } from "../OrgLogo";
import { BookPanel } from "./BookPanel";
import { fetchOrgBySlug } from "./org-reader";
import { PeopleSection } from "./PeopleSection";
import { PlanTicket } from "./PlanTicket";

// ISR per orgSlug: no session is read here or above, and the read is scoped to
// public ACTIVE organisations. Plan and organisation writes purge the path.
export const revalidate = 300;

// Required for `revalidate` to apply to a dynamic segment; nothing is
// prerendered at build, and any slug renders on its first request.
export function generateStaticParams() {
  return [];
}

type Params = Promise<{ orgSlug: string }>;

export async function generateMetadata({
  params,
}: Readonly<{ params: Params }>): Promise<Metadata> {
  const { orgSlug } = await params;
  const org = await fetchOrgBySlug(orgSlug);
  if (!org) return { title: "Organisation not found" };
  return {
    title: `${org.name} | Familiarise`,
    description:
      org.description ?? `See what you can book at ${org.name} on Familiarise.`,
    alternates: {
      canonical: `/explore/enterprise/organisations/${orgSlug}`,
    },
    // A page with nothing to book has nothing for a search result to offer.
    ...(org.offers.length === 0 && { robots: { index: false } }),
  };
}

const FACT =
  "grid grid-cols-[8.5rem_minmax(0,1fr)] items-baseline gap-3 border-t-[1.5px] border-page-line py-2.5 [@media(min-width:1700px)]:grid-cols-[11.5rem_minmax(0,1fr)]";

function Fact({
  term,
  children,
}: Readonly<{ term: string; children: ReactNode }>) {
  return (
    <div className={FACT}>
      <dt className="text-zinc-600">{term}</dt>
      <dd className="min-w-0 break-words font-semibold">{children}</dd>
    </div>
  );
}

function ProductShelf({
  products,
  seller,
}: Readonly<{ products: PublicProductCard[]; seller: string }>) {
  const gstRegistered = isPlatformGstRegistered();
  return (
    <ul className="grid grid-cols-2 gap-6 sm:grid-cols-[repeat(auto-fill,minmax(13rem,15rem))]">
      {products.map((product) => (
        <li key={product.id} className="min-w-0">
          <Link
            href={`/explore/products/${product.slug}`}
            className={cn("group block", FOCUS)}
          >
            <ProductCover
              title={product.title}
              category={product.category}
              seller={seller}
              imagePath={product.coverImagePath}
            />
            <b className="mt-3 block break-words text-lg leading-snug group-hover:underline">
              {product.title}
            </b>
            <span className="block text-zinc-600">
              {product.fileCount} {product.fileCount === 1 ? "file" : "files"}
            </span>
            <span className="mt-1 flex flex-wrap items-baseline gap-x-2 font-headline text-2xl font-extrabold [&>s]:font-sans [&>s]:text-sm">
              <ProductCardPrice
                pricePaise={product.pricePaise}
                struckPricePaise={product.struckPricePaise}
                struckUntil={product.struckUntil}
                gstRegistered={gstRegistered}
              />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export default async function OrgProfilePage({
  params,
}: Readonly<{ params: Params }>) {
  const org = await fetchOrgBySlug((await params).orgSlug);
  if (!org) notFound();
  const products = await getOrganizationDigitalProducts(org.id);

  const menu = [
    org.people.length > 0 && { id: "people", label: "People" },
    org.programs.length > 0 && { id: "programs", label: "Classes and more" },
    products.length > 0 && { id: "products", label: "Digital products" },
  ].filter((item) => item !== false);
  const [first] = org.people;

  return (
    <Shell palette={PALETTES.pine}>
      <header className={cn(WRAP, "pb-9 pt-3 md:pb-12")}>
        <Link
          href="/explore/enterprise/organisations"
          className={cn(TEXT_LINK, "text-[0.9375rem]")}
        >
          ← All colleges and academies
        </Link>
        {org.banner && (
          <div className="relative mt-1.5 h-44 overflow-hidden rounded-[28px] md:h-[clamp(200px,20vw,420px)]">
            <Image
              src={org.banner}
              alt=""
              fill
              priority
              sizes="100vw"
              className="object-cover"
            />
          </div>
        )}
        <div className="mt-5 grid gap-x-[clamp(2rem,4vw,6rem)] gap-y-7 lg:grid-cols-[minmax(0,1.7fr)_minmax(20rem,1fr)] lg:items-end">
          <div className="min-w-0">
            <div className="flex items-center gap-4">
              {org.logo && (
                <OrgLogo
                  name={org.name}
                  logo={org.logo}
                  className="h-16 w-16 md:h-20 md:w-20"
                />
              )}
              {org.directoryType && (
                <p className="text-lg font-semibold">
                  {ORG_DIRECTORY_TYPE_LABEL[org.directoryType]}
                </p>
              )}
            </div>
            <h1
              className={cn(
                "mt-4 text-balance break-words font-headline font-extrabold tracking-[-0.045em]",
                org.name.length > 50
                  ? "text-[clamp(2.25rem,4.4vw,6rem)]"
                  : "text-[clamp(2.75rem,6vw,9rem)]",
                // After the size, or the class merge drops it.
                "leading-[0.98]",
              )}
            >
              {org.name}
            </h1>
            {org.description && (
              <p className="mt-5 max-w-[34em] whitespace-pre-line text-[clamp(1.1875rem,1.5vw,1.75rem)] leading-snug">
                {org.description}
              </p>
            )}
          </div>
          <dl className="min-w-0 text-[0.9375rem] [@media(min-width:1700px)]:text-lg">
            {org.people.length > 0 && (
              <Fact term="People to talk to">{org.people.length}</Fact>
            )}
            {org.offers.length > 0 && (
              <Fact term="You can book">
                {org.offers.map(offerLabel).join(", ")}
              </Fact>
            )}
            {org.topics.length > 0 && (
              <Fact term="They help with">{org.topics.join(", ")}</Fact>
            )}
            {org.website && (
              <Fact term="Website">
                <a
                  href={org.website}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    "inline-flex min-h-11 max-w-full items-center break-all underline underline-offset-4",
                    FOCUS,
                  )}
                >
                  {org.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                </a>
              </Fact>
            )}
          </dl>
        </div>
      </header>

      <DetailsFrame
        menu={menu}
        menuLabel="On this page"
        panel={
          <BookPanel
            organizationId={org.id}
            name={org.name}
            canSponsor={org.canSponsor}
            peopleCount={org.people.length}
            onlyPerson={
              org.people.length === 1
                ? { id: first.id, name: first.name }
                : null
            }
            callFromPaise={org.callFromPaise}
          />
        }
      >
        {org.offers.length === 0 && (
          <div className="pt-10">
            <WarmPanel
              title="Nothing to book here right now"
              text={`${org.name} has a page, but nothing you can book at the moment. Another expert may be able to help with the same thing.`}
            >
              <Link href="/explore/experts" className={PANEL_BUTTON}>
                Find an expert
              </Link>
            </WarmPanel>
          </div>
        )}
        {org.people.length > 0 && <PeopleSection people={org.people} />}
        {org.programs.length > 0 && (
          <DetailsSection full id="programs" title="Join something they run">
            <ul className="grid gap-4">
              {org.programs.map((program) => (
                <li key={`${program.kind}-${program.id}`}>
                  <PlanTicket program={program} />
                </li>
              ))}
            </ul>
          </DetailsSection>
        )}
        {products.length > 0 && (
          <DetailsSection full id="products" title="Digital products from them">
            <ProductShelf products={products} seller={org.name} />
          </DetailsSection>
        )}
      </DetailsFrame>
    </Shell>
  );
}
