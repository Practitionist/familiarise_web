import Link from "next/link";
import type { ReactNode } from "react";

import { FOCUS } from "@/components/explore/details/styles";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { PolicyJump } from "./PolicyJump";
import { policyMenu } from "./policies";
import { withSectionIds } from "./sections";
import { POLICY_TEXT } from "./styles";

const MENU_LINK = cn(
  "flex min-h-10 items-center py-1.5 leading-snug text-zinc-600 underline-offset-4 hover:text-zinc-950 hover:underline aria-[current=page]:font-bold aria-[current=page]:text-zinc-950",
  FOCUS,
);

/**
 * The one reading layout of the policy pages: a menu of policies and sections
 * beside the text. The wording is each page's own; nothing here adds to it.
 */
export function PolicyPage({
  href,
  title,
  intro,
  heading,
  date,
  summary,
  children,
}: Readonly<{
  href: string;
  title: string;
  intro: ReactNode;
  /** The document's own name, shown when it differs from the page title. */
  heading: string;
  date: ReactNode;
  /** A short version shown ahead of the text. */
  summary?: ReactNode;
  children: ReactNode;
}>) {
  const policies = policyMenu();
  const { sections, content } = withSectionIds(children);
  return (
    <Shell palette={PALETTES.blush}>
      <div
        className={cn(
          WRAP,
          "grid gap-x-[6vw] pb-20 pt-8 md:pt-14 lg:grid-cols-[17rem_minmax(0,1fr)] xl:grid-cols-[19rem_minmax(0,1fr)]",
        )}
      >
        <aside className="hidden lg:block">
          <div className="sticky top-28 max-h-[calc(100vh-8rem)] space-y-7 overflow-y-auto pb-4 pr-3">
            <nav aria-label="Policies">
              <p className="font-bold">Our policies</p>
              <ul className="mt-1">
                {policies.map((policy) => (
                  <li key={policy.href}>
                    <Link
                      href={policy.href}
                      aria-current={policy.href === href ? "page" : undefined}
                      className={MENU_LINK}
                    >
                      {policy.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
            {sections.length > 2 && (
              <nav
                aria-label="On this page"
                className="border-t border-zinc-300 pt-6"
              >
                <p className="font-bold">On this page</p>
                <ul className="mt-1">
                  {sections.map((section) => (
                    <li key={section.id}>
                      <a href={`#${section.id}`} className={MENU_LINK}>
                        {section.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
          </div>
        </aside>
        <div className="min-w-0">
          <h1
            className={cn(
              HEADING,
              "max-w-[13em] text-[clamp(2.25rem,4vw,4.5rem)] leading-none",
            )}
          >
            {title}
          </h1>
          <p data-part="intro" className={cn(LEAD, "mt-4")}>
            {intro}
          </p>
          <p data-part="date" className="mt-3 text-zinc-600">
            {date}
          </p>
          <PolicyJump current={href} policies={policies} sections={sections} />
          {summary}
          {heading !== title && (
            <p data-part="title" className="mt-10 text-lg font-bold">
              {heading}
            </p>
          )}
          <div data-part="text" className={POLICY_TEXT}>
            {content}
          </div>
        </div>
      </div>
    </Shell>
  );
}
