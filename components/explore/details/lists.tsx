import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import { DISPLAY } from "./styles";

const RULE = "border-t-[1.5px] border-page-line last:border-b-[1.5px]";

/** Short lines between rules. */
export function RuledList({
  items,
  large = false,
}: Readonly<{ items: readonly string[]; large?: boolean }>) {
  return (
    <ul>
      {items.map((item) => (
        <li
          key={item}
          className={cn(
            RULE,
            "break-words py-4",
            large
              ? "text-balance font-headline text-[clamp(1.4375rem,1.8vw,2.125rem)] font-extrabold leading-tight tracking-[-0.03em]"
              : "text-lg [@media(min-width:1700px)]:text-xl",
          )}
        >
          {item}
        </li>
      ))}
    </ul>
  );
}

/** A numbered list with large figures: what a learner leaves with, or the steps of a plan. */
export function NumberedList({
  items,
  start = 1,
}: Readonly<{
  items: readonly { key: string; title: string; body?: ReactNode }[];
  /** The first figure, for a list that carries on from the one above it. */
  start?: number;
}>) {
  return (
    <ol start={start}>
      {items.map((item, index) => (
        <li
          key={item.key}
          className={cn(
            RULE,
            "grid grid-cols-[3rem_minmax(0,1fr)] items-baseline gap-2 py-5 md:grid-cols-[clamp(3.25rem,5vw,4.75rem)_minmax(0,1fr)]",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              DISPLAY,
              "text-[clamp(2.125rem,4vw,3.5rem)] leading-none text-page-deep",
            )}
          >
            {start + index}
          </span>
          <div className="min-w-0 break-words">
            <p className="text-balance font-headline text-[clamp(1.375rem,1.8vw,2.125rem)] font-extrabold leading-tight tracking-[-0.03em]">
              {item.title}
            </p>
            {item.body}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Extra detail that opens on a tap. */
export function Fold({
  title,
  open = false,
  children,
}: Readonly<{ title: string; open?: boolean; children: ReactNode }>) {
  return (
    <details open={open} className={cn(RULE, "group/fold")}>
      <summary className="flex min-h-[3.75rem] cursor-pointer list-none items-center justify-between gap-5 py-3 text-lg font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep [&::-webkit-details-marker]:hidden [@media(min-width:1700px)]:text-xl">
        <span className="min-w-0 break-words">{title}</span>
        <span aria-hidden="true" className="flex-none text-2xl leading-none">
          <span className="group-open/fold:hidden">+</span>
          <span className="hidden group-open/fold:inline">−</span>
        </span>
      </summary>
      <div className="max-w-[40em] whitespace-pre-line break-words pb-5">
        {children}
      </div>
    </details>
  );
}

/** The key facts in one strip. */
export function Facts({
  facts,
  className,
}: Readonly<{
  facts: readonly { label: string; value: ReactNode }[];
  className?: string;
}>) {
  return (
    <dl
      className={cn(
        "grid grid-cols-2 gap-x-4 border-b-2 border-page-deep md:grid-cols-4",
        className,
      )}
    >
      {facts.map((fact) => (
        <div
          key={fact.label}
          className="min-w-0 border-t-[1.5px] border-page-line py-4"
        >
          <dt className="text-sm text-zinc-600">{fact.label}</dt>
          <dd className="break-words font-headline text-[clamp(1.25rem,1.5vw,1.75rem)] font-extrabold leading-tight tracking-[-0.02em]">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
