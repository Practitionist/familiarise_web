import type { Metadata } from "next";
import { Suspense } from "react";

import { Closing } from "@/components/marketing/Closing";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero } from "@/components/marketing/Hero";
import { ProductListings } from "@/components/marketing/Listings";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, Section, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { RefundRule } from "./_components/RefundRule";
import { CTA, FAQS, KINDS, SAMPLE_GROUPS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/digital-products" },
  title: "Guides, Templates and Videos by Experts | Familiarise",
  description:
    "Pay once and keep it in your library. Full refund until you first download or play a file.",
};

const ON_LIGHT = "bg-[#b3173f] text-white";

const KIND_TONES = ["bg-page-soft", "bg-[#b3173f] text-white", "bg-[#ffe3e8]"];

export default function DigitalProductsPage() {
  return (
    <Shell palette={PALETTES.butter} cta={CTA} ctaClassName={ON_LIGHT}>
      <div className="bg-page-soft">
        <Hero
          title="Take their notes home."
          subtitle="Guides, templates, audio and video made by experts. Pay once and keep it in your library for as long as you like."
          note="Changed your mind? Full refund until you first download or play a file. Just ask our support team."
          cta={CTA}
          ctaClassName={ON_LIGHT}
        />
      </div>
      <div className="bg-[linear-gradient(var(--page-soft)_50%,#fff_50%)] pb-4 pt-16">
        <div className={cn(WRAP, "grid place-items-center")}>
          <div className="relative w-full max-w-[980px] rounded-[6px_24px_24px_24px] bg-white p-[clamp(1.375rem,3vw,2.75rem)] shadow-[0_24px_70px_rgba(0,0,0,0.2)]">
            <p className="absolute bottom-full left-0 rounded-t-[14px] bg-white px-6 py-3 font-bold">
              What’s inside
            </p>
            <div className="flex flex-wrap justify-between gap-4">
              <div>
                <h2 className="text-2xl font-bold md:text-[1.75rem]">
                  The first-job kit
                </h2>
                <p>by a sample expert</p>
              </div>
              <p className="whitespace-nowrap text-[1.75rem] font-bold">₹499</p>
            </div>
            {SAMPLE_GROUPS.map((group) => (
              <div key={group.title}>
                <h3 className="mt-6 font-bold">{group.title}</h3>
                <ul>
                  {group.files.map((file) => (
                    <li
                      key={file.name}
                      className="flex items-center gap-4 border-b border-zinc-200 py-3.5"
                    >
                      <span
                        className={cn(
                          "grid h-[3.625rem] w-12 shrink-0 place-items-center rounded-[5px_14px_5px_5px] text-[0.8125rem] font-bold text-white",
                          file.colour,
                        )}
                      >
                        {file.type}
                      </span>
                      <span className="min-w-0">{file.name}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
      <p className="px-5 py-3 text-center text-sm text-zinc-600">
        An example product. File names are listed on the product page before you
        buy.
      </p>
      <Section title="All sorts of useful">
        <ul className="flex flex-wrap gap-3.5">
          {KINDS.map((kind, i) => (
            <li
              key={kind}
              className={cn(
                "rounded-full px-6 py-2.5 font-headline text-[clamp(1.75rem,4.2vw,3.875rem)] font-extrabold tracking-[-0.04em]",
                KIND_TONES[i % KIND_TONES.length],
              )}
            >
              {kind}
            </li>
          ))}
        </ul>
      </Section>
      <RefundRule />
      <div className="[&>section+section]:pt-0">
        <section className="py-[clamp(4.25rem,8.5vw,8rem)]">
          <div
            className={cn(
              WRAP,
              "grid items-start gap-8 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
            )}
          >
            <h2 className={HEADING}>It stays yours, and stays fresh</h2>
            <div className="space-y-5">
              <p className={LEAD}>
                Everything you buy lives in your library. If the maker replaces
                a file with a better version, you get the new one at no extra
                cost.
              </p>
              <p className={LEAD}>
                Videos play inside Familiarise. Some can be downloaded too; the
                product page will tell you.
              </p>
            </div>
          </div>
        </section>
        <Suspense fallback={null}>
          <ProductListings
            title="On the shelf"
            cta={{ label: "See the whole shelf", href: CTA.href }}
          />
        </Suspense>
        <OfferCompare current="/digital-products" />
      </div>
      <Faqs items={FAQS} />
      <Closing
        title="Someone already wrote down what you need."
        description="Browse what experts have made, and keep what helps."
        cta={CTA}
        ctaClassName="bg-page-soft text-page-deep focus-visible:outline-white"
      />
    </Shell>
  );
}
