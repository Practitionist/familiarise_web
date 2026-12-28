import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PublicBreadcrumb } from "@/components/explore/PublicBreadcrumb";
import { JsonLd } from "@/components/seo/JsonLd";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import { PANEL_BUTTON, PANEL_LINK } from "@/components/explore/WarmPanel";
import { LEAD, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { PALETTES } from "@/components/marketing/palettes";
import {
  getExpertsMetadata,
  getTopExpertsInDomain,
} from "@/lib/data/explore-experts";
import { domainPath, findDomainBySlug } from "@/lib/explore/domain-slug";
import { cn } from "@/utils/tailwind";
import { fieldDetail } from "@/components/home/fields";
import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import { FOCUS } from "../../components/theme";

// Same cache window as the listing it summarises; the domain list and the
// expert rows are shared data-cache entries, so a profile edit refreshes both.
export const revalidate = 300;

export function generateStaticParams() {
  return [];
}

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

type Params = Promise<{ domain: string }>;

async function loadDomain(slug: string) {
  const metadata = await getExpertsMetadata();
  const domain = findDomainBySlug(metadata.domains, slug);
  if (!domain) return null;
  const count =
    metadata.expertMetadata.expertsByDomain.find(
      (entry) => entry.id === domain.id,
    )?.expertCount ?? 0;
  const subdomains = metadata.subdomains.filter(
    (subdomain) => subdomain.domainId === domain.id,
  );
  return {
    domain,
    count,
    total: metadata.expertMetadata.totalExperts,
    domains: metadata.domains,
    subdomains,
  };
}

export async function generateMetadata({
  params,
}: Readonly<{ params: Params }>): Promise<Metadata> {
  const { domain: slug } = await params;
  const found = await loadDomain(slug).catch(() => null);
  if (!found) return { robots: { index: false } };
  const { domain, count } = found;
  const title = `${domain.name} experts | Familiarise`;
  const who = count > 0 ? `${count} vetted` : "vetted";
  const description = `Book a session with ${who} ${domain.name.toLowerCase()} experts. Compare ratings, experience and prices.`;
  return {
    title,
    description,
    alternates: { canonical: domainPath(domain.name) },
    openGraph: { title, description, url: domainPath(domain.name) },
  };
}

export default async function ExpertsByFieldPage({
  params,
}: Readonly<{ params: Params }>) {
  const { domain: slug } = await params;
  const found = await loadDomain(slug);
  if (!found) notFound();
  const { domain, count, total, domains, subdomains } = found;
  const detail = fieldDetail(domain.name);
  // The field's real subdomains open a filtered directory; the curated topics are a fallback search.
  const topics =
    subdomains.length > 0
      ? subdomains.map((subdomain) => ({
          label: subdomain.name,
          href: `/explore/experts?domain=${domain.id}&subdomain=${subdomain.id}`,
        }))
      : (detail?.topics ?? []).map((topic) => ({
          label: topic,
          href: `/explore/experts?domain=${domain.id}&search=${encodeURIComponent(topic)}`,
        }));
  const experts = await getTopExpertsInDomain(domain.id, 12);
  const others = domains.filter((d) => d.id !== domain.id);
  const noun = count === 1 ? "expert" : "experts";
  const countSentence =
    count > 0
      ? `${count} vetted ${noun} in ${domain.name.toLowerCase()}. `
      : "";

  const itemList = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: `${domain.name} experts`,
    url: `${BASE_URL}${domainPath(domain.name)}`,
    mainEntity: {
      "@type": "ItemList",
      itemListElement: experts.map((expert, index) => ({
        "@type": "ListItem",
        position: index + 1,
        url: `${BASE_URL}/explore/experts/${expert.id}`,
        name: expert.user.name ?? undefined,
      })),
    },
  };

  const pill = cn(
    "inline-flex min-h-11 items-center rounded-full border-2 border-page-deep px-4 text-[0.9375rem] font-semibold hover:bg-page-soft",
    FOCUS,
  );
  const subheading =
    "font-headline text-[clamp(1.875rem,3vw,2.875rem)] font-extrabold leading-none tracking-[-0.045em]";

  return (
    <Shell
      palette={PALETTES.wine}
      cta={{
        label: "Find your person",
        href: `/explore/experts?domain=${domain.id}`,
      }}
    >
      <JsonLd data={itemList} />
      <div className={cn(WRAP, "pt-5")}>
        <PublicBreadcrumb
          items={[
            { label: "Experts", href: "/explore/experts" },
            { label: domain.name },
          ]}
        />
      </div>

      <header
        className={cn(
          WRAP,
          "grid gap-8 py-8 md:py-10",
          detail?.photo && "lg:grid-cols-2 lg:items-center",
        )}
      >
        <div>
          <h1 className="text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
            {domain.name} experts
          </h1>
          {detail && <p className={cn(LEAD, "mt-4")}>{detail.tagline}</p>}
          <p className="mt-2 text-zinc-600">
            {countSentence}
            Compare ratings, experience and prices, then book a session.
          </p>
          <Link
            href={`/explore/experts?domain=${domain.id}`}
            className={cn(
              "mt-6 inline-flex min-h-12 items-center rounded-[14px] bg-page-deep px-6 font-bold text-white hover:opacity-90",
              FOCUS,
            )}
          >
            Filter all {domain.name.toLowerCase()} experts
          </Link>
        </div>
        {detail?.photo && (
          <div className="relative h-56 overflow-hidden rounded-3xl md:h-80">
            <Image
              src={detail.photo.src}
              alt={detail.photo.alt}
              fill
              priority
              sizes="(min-width: 1024px) 45vw, 100vw"
              className="object-cover"
            />
          </div>
        )}
      </header>

      <div className={cn(WRAP, "space-y-10 pb-16")}>
        {topics.length > 0 && (
          <nav aria-label={`Popular topics in ${domain.name}`}>
            <h2 className={subheading}>Popular topics</h2>
            <ul className="mt-4 flex flex-wrap gap-2">
              {topics.map((topic) => (
                <li key={topic.label}>
                  <Link href={topic.href} className={pill}>
                    {topic.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}

        <section>
          <h2 className={subheading}>
            Top {domain.name.toLowerCase()} experts
          </h2>
          {experts.length > 0 && (
            <div className="mt-5 grid gap-5 sm:grid-cols-[repeat(auto-fill,minmax(17rem,1fr))]">
              {experts.map((expert) => (
                <ExpertMiniCard
                  key={expert.id}
                  expert={expert}
                  className="w-auto"
                />
              ))}
            </div>
          )}
          {experts.length === 0 && total === 0 && (
            <div className="mt-5">
              <OpeningSoon
                level="h3"
                text="Experts you can book one to one will be listed here. Tell us what you need and we’ll help you look."
              >
                <Link href="/contactus" className={PANEL_BUTTON}>
                  Tell us what you need
                </Link>
                <Link href="/become-an-expert" className={PANEL_LINK}>
                  Become an expert
                </Link>
              </OpeningSoon>
            </div>
          )}
          {experts.length === 0 && total > 0 && (
            <p className="mt-4 text-zinc-600">
              No listed experts in this field yet.
            </p>
          )}
        </section>

        {others.length > 0 && (
          <nav aria-label="Other fields">
            <h2 className="text-lg font-bold">Other fields</h2>
            <ul className="mt-3 flex flex-wrap gap-2">
              {others.map((other) => (
                <li key={other.id}>
                  <Link href={domainPath(other.name)} className={pill}>
                    {other.name}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </Shell>
  );
}
