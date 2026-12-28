import { ArrowLeft, ArrowRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

import { WRAP } from "./Section";

/** The parts shared by the pages people read or do one small task on. */

export const RULE = "border-t-[1.5px] border-page-line";
export const H3 =
  "font-headline text-[clamp(1.375rem,1.7vw,2rem)] font-extrabold leading-tight tracking-[-0.03em]";
/** A text link inside a long list of links. */
export const LIST_LINK = cn(
  "font-semibold underline decoration-page-line decoration-2 underline-offset-[5px] hover:decoration-page-deep",
  FOCUS,
);
/** The title of a page that is one message and one next step. */
export const TASK_TITLE =
  "text-balance font-headline text-[clamp(2.125rem,4vw,3.75rem)] font-extrabold leading-[1.02] tracking-[-0.04em]";

export function BackLink({
  href,
  children,
}: Readonly<{ href: string; children: ReactNode }>) {
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex min-h-11 items-center gap-2 font-bold underline-offset-[5px] hover:underline",
        FOCUS,
      )}
    >
      <ArrowLeft aria-hidden className="h-5 w-5" />
      {children}
    </Link>
  );
}

/** A ruled row that opens something; the list closes itself with a bottom rule. */
export function RuledRows({
  rows,
  big,
}: Readonly<{
  rows: readonly { href: string; title: string; text?: string }[];
  big?: boolean;
}>) {
  return (
    <ul className="border-b-[1.5px] border-page-line">
      {rows.map(({ href, title, text }) => (
        <li key={href} className={RULE}>
          <Link
            href={href}
            className={cn(
              "group flex min-h-14 items-center justify-between gap-6 py-4",
              FOCUS,
            )}
          >
            <span className="min-w-0">
              <span
                className={cn(
                  "block font-bold underline-offset-4 group-hover:underline",
                  big && "text-lg",
                )}
              >
                {title}
              </span>
              {text && (
                <span className="mt-1 block max-w-[44em] text-zinc-600">
                  {text}
                </span>
              )}
            </span>
            <ArrowRight aria-hidden className="h-5 w-5 shrink-0" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** A centred column for a message and its next step. */
export function TaskColumn({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className={cn(WRAP, "py-12 md:py-20")}>
      <div className="mx-auto max-w-[36rem]">{children}</div>
    </div>
  );
}

export function TaskActions({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-3">
      {children}
    </div>
  );
}
