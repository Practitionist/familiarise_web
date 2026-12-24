import { ArrowRight, Check, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import type { Card, Quote } from "./types";

const TILE_TONES = [
  "bg-indigo-600 text-white",
  "bg-lime-300 text-zinc-950",
  "bg-amber-300 text-zinc-950",
  "bg-fuchsia-600 text-white",
];

export function Tiles({
  items,
}: Readonly<{ items: { label: string; href: string; icon: LucideIcon }[] }>) {
  return (
    <ul className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {items.map(({ label, href, icon: Icon }, i) => (
        <li key={href}>
          <Link
            href={href}
            className={cn(
              "flex h-40 flex-col justify-between rounded-3xl p-5 transition-transform hover:-translate-y-1",
              TILE_TONES[i % TILE_TONES.length],
            )}
          >
            <Icon className="h-8 w-8" />
            <span className="text-fluid-lg font-bold leading-tight">
              {label}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function FeatureGrid({
  items,
}: Readonly<{ items: (Card & { icon: LucideIcon })[] }>) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map(({ title, description, href, icon: Icon }) => (
        <li
          key={title}
          className="rounded-3xl border border-border bg-card p-6 md:p-8"
        >
          <span className="inline-flex rounded-2xl bg-indigo-100 p-3 dark:bg-indigo-900/50">
            <Icon className="h-6 w-6 text-indigo-600 dark:text-indigo-300" />
          </span>
          <h3 className="mt-5 text-fluid-lg font-bold text-foreground">
            {title}
          </h3>
          <p className="mt-2 leading-relaxed text-muted-foreground">
            {description}
          </p>
          {href && (
            <Link
              href={href}
              className="mt-4 inline-flex items-center gap-1.5 font-semibold text-indigo-600 hover:underline dark:text-indigo-300"
            >
              Explore <ArrowRight className="h-4 w-4" />
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Text and a picture side by side, swapping sides row by row. */
export function Showcase({
  items,
}: Readonly<{
  items: (Card & { points: string[]; visual: ReactNode })[];
}>) {
  return (
    <ol className="space-y-16 md:space-y-24">
      {items.map((item, i) => (
        <li
          key={item.title}
          className="grid grid-cols-1 items-center gap-8 md:grid-cols-2 md:gap-16"
        >
          <div className={cn(i % 2 === 1 && "md:order-2")}>
            <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-indigo-600 text-fluid-lg font-bold text-white">
              {i + 1}
            </span>
            <h3 className="mt-5 text-fluid-2xl md:text-fluid-3xl font-bold text-foreground">
              {item.title}
            </h3>
            <p className="mt-3 text-fluid-lg leading-relaxed text-muted-foreground">
              {item.description}
            </p>
            <ul className="mt-5 space-y-2">
              {item.points.map((point) => (
                <li key={point} className="flex gap-3 text-foreground">
                  <Check className="mt-1 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
                  {point}
                </li>
              ))}
            </ul>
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
    <ol className="space-y-4">
      {items.map((item) => (
        <li
          key={item.title}
          className="grid gap-3 rounded-3xl bg-card p-6 md:grid-cols-[14rem_1fr] md:p-8"
        >
          <p>
            <span className="inline-block rounded-full bg-lime-300 px-3 py-1 text-fluid-sm font-bold text-zinc-950">
              {item.label}
            </span>
          </p>
          <div>
            <h3 className="text-fluid-xl font-bold text-foreground">
              {item.title}
            </h3>
            <p className="mt-2 leading-relaxed text-muted-foreground">
              {item.description}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function Numbered({ items }: Readonly<{ items: Card[] }>) {
  return (
    <ul className="grid gap-4 md:grid-cols-2">
      {items.map((item, i) => (
        <li key={item.title} className="rounded-3xl bg-card p-6 md:p-8">
          <span className="text-fluid-4xl font-extrabold text-indigo-600 dark:text-indigo-300">
            0{i + 1}
          </span>
          <h3 className="mt-3 text-fluid-xl font-bold text-foreground">
            {item.title}
          </h3>
          <p className="mt-2 leading-relaxed text-muted-foreground">
            {item.description}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** A table on wide screens; on a phone each row becomes a card. */
export function CompareTable({
  columns,
  rows,
}: Readonly<{
  columns: string[];
  rows: { criterion: string; values: string[] }[];
}>) {
  return (
    <div className="space-y-4 md:space-y-0 md:overflow-hidden md:rounded-3xl md:border md:border-border md:bg-card">
      <div className="hidden grid-cols-4 md:grid">
        <span />
        {columns.map((column, i) => (
          <p
            key={column}
            className={cn(
              "p-5 font-bold text-foreground",
              i === columns.length - 1 && "bg-indigo-600 text-white",
            )}
          >
            {column}
          </p>
        ))}
      </div>
      {rows.map((row) => (
        <div
          key={row.criterion}
          className="grid rounded-3xl border border-border bg-card p-5 md:grid-cols-4 md:rounded-none md:border-0 md:border-t md:p-0"
        >
          <h3 className="font-bold text-foreground md:p-5">{row.criterion}</h3>
          {row.values.map((value, i) => (
            <p
              key={columns[i]}
              className={cn(
                "mt-3 text-fluid-sm leading-relaxed text-muted-foreground md:mt-0 md:p-5",
                i === columns.length - 1 &&
                  "rounded-xl bg-indigo-50 p-3 text-foreground dark:bg-indigo-950/40 md:rounded-none",
              )}
            >
              <span className="block font-semibold text-foreground md:sr-only">
                {columns[i]}
              </span>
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
    <ul className="grid gap-4 md:grid-cols-3">
      {items.map((quote) => (
        <li key={quote.text} className="rounded-3xl bg-card p-6">
          <blockquote className="text-foreground">{quote.text}</blockquote>
          <p className="mt-3 text-fluid-sm text-muted-foreground">
            {quote.name}, {quote.role}
          </p>
        </li>
      ))}
    </ul>
  );
}
