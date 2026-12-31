import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";

import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import {
  COMPANY_INFO,
  CUSTOMER_CARE,
  DARK_PATTERN_AUDIT,
  isDarkPatternAuditSigned,
} from "@/lib/company";
import { cn } from "@/utils/tailwind";

import {
  ACK_PROMISE_COPY,
  ANTI_SCAM_NOTICE,
  PAGE_META,
  BUSINESS_HOURS,
  SUPPORT_LINKS,
  contactNumberRows,
  getMailtoLink,
  getTelLink,
} from "../constants";
import { ContactForm } from "./ContactForm";

export const metadata: Metadata = {
  alternates: { canonical: "/contactus" },
  title: `${PAGE_META.contact.title} | Familiarise`,
  description: PAGE_META.contact.description,
};

const HELP_LINKS = [
  ...SUPPORT_LINKS,
  ...(isDarkPatternAuditSigned(DARK_PATTERN_AUDIT)
    ? [
        {
          href: "/compliance-certificate",
          label: "Dark-Pattern Compliance Certificate",
        },
      ]
    : []),
];

const LINK =
  "font-semibold underline underline-offset-4 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current";

function Detail({
  label,
  children,
}: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="border-t-[1.5px] border-page-line py-5">
      <dt className="font-bold">{label}</dt>
      <dd className="mt-1">{children}</dd>
    </div>
  );
}

export default function ContactUsPage() {
  return (
    <Shell
      palette={PALETTES.blush}
      cta={{ label: "Go to the form", href: "#contact-form" }}
    >
      <div
        className={cn(
          WRAP,
          "grid items-start gap-10 py-10 md:py-16 lg:grid-cols-2 lg:gap-[5vw] 2xl:grid-cols-[1.15fr_1fr]",
        )}
      >
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h1 className={HEADING}>Tell us what’s going on.</h1>
          <p className={cn(LEAD, "mt-5")}>{PAGE_META.contact.description}</p>

          <h2 className="mt-10 text-xl font-extrabold">How to reach us</h2>
          <dl className="mt-3">
            <Detail label="Email">
              Support and general inquiries:{" "}
              <a href={getMailtoLink()} className={LINK}>
                {COMPANY_INFO.email}
              </a>
            </Detail>
            {contactNumberRows(CUSTOMER_CARE).map((row) => (
              <Detail key={row.label} label={row.label}>
                <a href={getTelLink(row.value)} className={LINK}>
                  {row.value}
                </a>
                <span className="block text-sm text-zinc-600">
                  (Available during business hours)
                </span>
              </Detail>
            ))}
            <Detail label="Business hours">
              {BUSINESS_HOURS.weekdays}
              <br />
              {BUSINESS_HOURS.saturday}
              <br />
              {BUSINESS_HOURS.sunday}
            </Detail>
            <Detail label="Registered office">
              <span className="font-semibold">{COMPANY_INFO.name}</span>
              <br />
              {COMPANY_INFO.registeredAddress}
              <br />
              CIN: {COMPANY_INFO.cin}
            </Detail>
          </dl>

          <h2 className="mt-8 text-xl font-extrabold">Help resources</h2>
          <p className="mt-2">
            Before contacting us, you may find answers to your questions in our
            help resources:
          </p>
          <ul className="mt-3 space-y-2">
            {HELP_LINKS.map((link) => (
              <li key={link.href}>
                <Link href={link.href} className={LINK}>
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>

          <dl className="mt-10">
            <Detail label="Quick response">
              We acknowledge all inquiries {ACK_PROMISE_COPY}
            </Detail>
            <Detail label="Professional support">{ANTI_SCAM_NOTICE}</Detail>
            <Detail label="Payments and refunds">
              Report failed debits or refund issues promptly with your booking
              reference for priority reconciliation.
            </Detail>
          </dl>
        </div>
        <div
          id="contact-form"
          className="min-w-0 scroll-mt-24 rounded-[28px] bg-page-soft p-3 md:p-7"
        >
          <div className="rounded-[20px] bg-white p-4 md:p-8">
            <h2 className="text-2xl font-extrabold">Send us a message</h2>
            <p className="mb-6 mt-1 text-zinc-600">
              Fill out the form below and we’ll get back to you as soon as
              possible.
            </p>
            {/* ContactForm reads ?category= for deep links from /support. */}
            <Suspense>
              <ContactForm />
            </Suspense>
          </div>
        </div>
      </div>
    </Shell>
  );
}
