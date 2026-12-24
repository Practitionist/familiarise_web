import { ArrowUpRight } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import type { Card, Quote } from "./types";

/** Large text rows separated by rules; the whole row is the link. */
export function LinkRows({
  items,
}: Readonly<{ items: (Card & { href: string })[] }>) {
  return (
    <ul className="border-t border-current">
      {items.map((item) => (
        <li key={item.href} className="border-b border-current">
          <Link
            href={item.href}
            className="group flex items-baseline justify-between gap-6 py-5"
          >
            <span className="flex flex-col gap-1 md:flex-row md:items-baseline md:gap-8">
              <span className="text-fluid-2xl font-bold md:w-72">
                {item.title}
              </span>
              <span className="opacity-75">{item.description}</span>
            </span>
            <ArrowUpRight className="h-6 w-6 shrink-0 self-center transition-transform group-hover:translate-x-1 group-hover:-translate-y-1" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** A plain list of headed paragraphs. */
export function Entries({ items }: Readonly<{ items: Card[] }>) {
  return (
    <dl className="space-y-8">
      {items.map((item) => (
        <div key={item.title} className="border-t-4 border-coral pt-4">
          <dt className="text-fluid-xl font-bold">{item.title}</dt>
          <dd className="mt-2 max-w-prose leading-relaxed opacity-75">
            {item.description}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function PhotoBeside({
  src,
  alt,
  children,
}: Readonly<{ src: string; alt: string; children: ReactNode }>) {
  return (
    <div className="grid grid-cols-1 items-start gap-10 md:grid-cols-2 md:gap-16">
      <div className="relative aspect-[4/5] overflow-hidden rounded-lg md:sticky md:top-28">
        <Image
          src={src}
          alt={alt}
          fill
          sizes="(min-width: 768px) 36rem, 100vw"
          className="object-cover"
        />
      </div>
      <div>{children}</div>
    </div>
  );
}

/** Text and a picture side by side, swapping sides row by row. */
export function Showcase({
  items,
}: Readonly<{
  items: (Card & { visual: ReactNode })[];
}>) {
  return (
    <ol className="space-y-16 md:space-y-24">
      {items.map((item, i) => (
        <li
          key={item.title}
          className="grid grid-cols-1 items-center gap-8 md:grid-cols-2 md:gap-16"
        >
          <div className={cn(i % 2 === 1 && "md:order-2")}>
            <p className="text-fluid-5xl font-extrabold text-coral">{i + 1}</p>
            <h3 className="mt-2 text-fluid-2xl md:text-fluid-3xl font-bold">
              {item.title}
            </h3>
            <p className="mt-3 max-w-prose text-fluid-lg leading-relaxed opacity-75">
              {item.description}
            </p>
          </div>
          <div className="mx-auto w-full max-w-md">{item.visual}</div>
        </li>
      ))}
    </ol>
  );
}

export function Timeline({
  items,
}: Readonly<{ items: (Card & { label: string })[] }>) {
  return (
    <ol>
      {items.map((item) => (
        <li
          key={item.title}
          className="grid gap-2 border-t border-white/25 py-8 md:grid-cols-[14rem_1fr] md:gap-8"
        >
          <p className="font-bold text-coral">{item.label}</p>
          <div>
            <h3 className="text-fluid-xl font-bold">{item.title}</h3>
            <p className="mt-2 max-w-prose leading-relaxed text-zinc-300">
              {item.description}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** A table on wide screens; on a phone each row stacks under its heading. */
export function CompareTable({
  columns,
  rows,
}: Readonly<{
  columns: string[];
  rows: { criterion: string; values: string[] }[];
}>) {
  const ours = columns.length - 1;
  return (
    <div>
      <div aria-hidden className="hidden grid-cols-4 md:grid">
        <span />
        {columns.map((column, i) => (
          <p
            key={column}
            className={cn(
              "p-4 font-bold",
              i === ours && "bg-lime-300 text-zinc-950",
            )}
          >
            {column}
          </p>
        ))}
      </div>
      {rows.map((row) => (
        <div
          key={row.criterion}
          className="grid border-t border-border py-5 md:grid-cols-4 md:py-0"
        >
          <h3 className="font-bold md:p-4">{row.criterion}</h3>
          {row.values.map((value, i) => (
            <p
              key={columns[i]}
              className={cn(
                "mt-3 leading-relaxed md:mt-0 md:p-4",
                i === ours
                  ? "bg-lime-300 p-3 text-zinc-950"
                  : "text-muted-foreground",
              )}
            >
              <span className="block font-bold md:sr-only">{columns[i]}</span>
              {value}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}

export function Quotes({ items }: Readonly<{ items: Quote[] }>) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-10 space-y-8">
      {items.map((quote) => (
        <li key={quote.text}>
          <blockquote className="text-fluid-xl">{quote.text}</blockquote>
          <p className="mt-2 opacity-75">
            {quote.name}, {quote.role}
          </p>
        </li>
      ))}
    </ul>
  );
}
