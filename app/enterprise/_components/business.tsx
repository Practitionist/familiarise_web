import type { ReactNode } from "react";

import { Closing } from "@/components/marketing/Closing";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero } from "@/components/marketing/Hero";
import { PALETTES } from "@/components/marketing/palettes";
import { SUBHEADING } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import type { Cta, Faq } from "@/components/marketing/types";
import { orgBillingNotice } from "@/lib/enterprise/availability";

export const DEMO_CTA: Cta = { label: "Talk to us", href: "/enterprise/demo" };

/** Every business page: its hero says what is not open yet, beside the claim it qualifies. */
export function BusinessPage({
  title,
  subtitle,
  faqs,
  closing,
  cta = DEMO_CTA,
  endsOnBand,
  children,
}: Readonly<{
  title: string;
  subtitle: string;
  faqs: Faq[];
  closing: { title: string; description: string };
  cta?: Cta;
  /** The last section has a coloured ground, so the questions need their own top space. */
  endsOnBand?: boolean;
  children: ReactNode;
}>) {
  return (
    <Shell palette={PALETTES.business} cta={cta}>
      <Hero
        title={title}
        subtitle={subtitle}
        cta={cta}
        note={
          orgBillingNotice && (
            <p className="mt-3 inline-block rounded-[14px] bg-page-soft px-5 py-4 font-semibold text-page-deep">
              {orgBillingNotice}
            </p>
          )
        }
      />
      {children}
      <Faqs items={faqs} flush={!endsOnBand} />
      <Closing {...closing} cta={cta} />
    </Shell>
  );
}

/** Ruled rows of a heading beside its explanation. */
export function Rows({
  items,
}: Readonly<{ items: { title: string; text: string }[] }>) {
  return (
    <dl>
      {items.map((item) => (
        <div
          key={item.title}
          className="grid gap-2 border-t-[1.5px] border-page-line py-6 md:grid-cols-[1fr_1.6fr] md:gap-[5vw]"
        >
          <dt className={SUBHEADING}>{item.title}</dt>
          <dd className="max-w-[36em] text-lg md:text-xl [@media(min-width:1700px)]:text-2xl">
            {item.text}
          </dd>
        </div>
      ))}
    </dl>
  );
}
