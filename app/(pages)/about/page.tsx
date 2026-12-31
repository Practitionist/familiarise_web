import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { Closing } from "@/components/marketing/Closing";
import { CtaLink } from "@/components/marketing/CtaLink";
import { Hero } from "@/components/marketing/Hero";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { LEAD, Section, SUBHEADING } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";
import { COMPANY_INFO, CUSTOMER_CARE } from "@/lib/company";
import { cn } from "@/utils/tailwind";

import { contactNumberRows, getMailtoLink, getTelLink } from "../constants";

export const metadata: Metadata = {
  alternates: { canonical: "/about" },
  title: "About Familiarise | Someone to ask",
  description:
    "Some people have a cousin at the company or a mentor at work. Familiarise is for everyone else: live sessions with experts, with the price shown before you pay.",
};

const CTA = { label: "Find your person", href: "/explore/experts" };

const BELIEFS = [
  {
    title: "Advice should come from someone who has done it.",
    text: "Our team reviews every expert’s profile and documents before it is listed, so you can read who you’d be talking to.",
  },
  {
    title: "You should see the price first.",
    text: "The total is shown before you pay, and there is no booking fee.",
  },
  {
    title: "Nobody should be promised a result.",
    text: "You pay for someone’s time and what they know. We don’t promise you a job, a rank or a score.",
  },
  {
    title: "Your call shouldn’t be recorded behind your back.",
    text: "A one-to-one call is recorded only if you both agree.",
  },
];

const LINK =
  "font-semibold underline underline-offset-4 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current";

function Detail({
  label,
  children,
}: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="grid gap-1 border-t-[1.5px] border-page-line py-5 md:grid-cols-[1fr_2fr] md:gap-8">
      <dt className="font-bold">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export default function AboutPage() {
  return (
    <Shell palette={PALETTES.wine} cta={CTA}>
      <Hero
        title="Everyone should have someone to ask."
        subtitle="Some people have a cousin at the company, a mentor at work, an alumni network. Familiarise is for everyone else."
        cta={CTA}
      />
      <div className="relative h-[16rem] w-full md:h-[34rem]">
        <Image
          src="/images/marketing/table.webp"
          alt="Two people talking across a wooden table, one with an open notebook and a pen"
          fill
          priority
          sizes="100vw"
          className="object-cover"
        />
      </div>
      <Section title="What we believe" tone="soft">
        <ul>
          {BELIEFS.map((belief) => (
            <li
              key={belief.title}
              className="grid gap-3 border-t-[1.5px] border-page-line py-7 md:grid-cols-[1fr_1.3fr] md:gap-[6vw]"
            >
              <h3 className={SUBHEADING}>{belief.title}</h3>
              <p className="max-w-[34em] text-lg md:text-xl [@media(min-width:1700px)]:text-2xl">
                {belief.text}
              </p>
            </li>
          ))}
        </ul>
      </Section>
      <OfferCompare title="Five ways to learn from someone" />
      <Trust flush />
      <Section title="Know something worth sharing?" tone="soft">
        <p className={cn(LEAD, "mb-8")}>
          Set your own price for calls, mentorships, classes, webinars or
          digital products.
        </p>
        <CtaLink
          cta={{ label: "Become an expert", href: "/become-an-expert" }}
        />
      </Section>
      <Section title="Who we are" split>
        <dl>
          <Detail label="Legal name">
            {COMPANY_INFO.name}
            <span className="block text-zinc-600">
              Familiarise is the platform operated by {COMPANY_INFO.name}.
            </span>
          </Detail>
          <Detail label="Corporate Identity Number (CIN)">
            {COMPANY_INFO.cin}
          </Detail>
          <Detail label="Registered office">
            {COMPANY_INFO.registeredAddress}
          </Detail>
          <Detail label="Contact email">
            <a href={getMailtoLink()} className={LINK}>
              {COMPANY_INFO.email}
            </a>
          </Detail>
          {contactNumberRows(CUSTOMER_CARE).map((row) => (
            <Detail key={row.label} label={row.label}>
              <a href={getTelLink(row.value)} className={LINK}>
                {row.value}
              </a>
            </Detail>
          ))}
          <Detail label="Support">
            For any questions or support, please{" "}
            <Link href="/contactus" className={LINK}>
              contact us
            </Link>
          </Detail>
        </dl>
      </Section>
      <Closing
        title="Who do you wish you could ask?"
        description="Search by skill, field, company, language or price."
        cta={CTA}
      />
    </Shell>
  );
}
