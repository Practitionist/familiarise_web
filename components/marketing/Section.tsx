import { ArrowRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import type { Card, Quote } from "./types";

export function Section({
  title,
  intro,
  muted,
  children,
}: Readonly<{
  title: string;
  intro?: string;
  muted?: boolean;
  children: ReactNode;
}>) {
  return (
    <section
      className={cn("py-12 md:py-20", muted ? "bg-muted/40" : "bg-background")}
    >
      <div className="container mx-auto max-w-5xl px-4 md:px-6">
        <h2 className="text-fluid-2xl md:text-fluid-3xl font-bold tracking-tight text-foreground">
          {title}
        </h2>
        {intro && (
          <p className="mt-3 max-w-2xl leading-relaxed text-muted-foreground">
            {intro}
          </p>
        )}
        <div className="mt-8">{children}</div>
      </div>
    </section>
  );
}

/** Rows on a phone, columns from `sm` up. */
export function Cards({ items }: Readonly<{ items: Card[] }>) {
  return (
    <ul
      className={cn(
        "grid gap-x-8 gap-y-6 sm:grid-cols-2",
        items.length % 3 === 0 && "lg:grid-cols-3",
      )}
    >
      {items.map((item) => (
        <li key={item.title} className="border-t border-border pt-4">
          <h3 className="font-semibold text-foreground">
            {item.href ? (
              <Link
                href={item.href}
                className="inline-flex items-center gap-1.5 hover:underline"
              >
                {item.title}
                <ArrowRight className="w-4 h-4" />
              </Link>
            ) : (
              item.title
            )}
          </h3>
          <p className="mt-1.5 text-fluid-sm leading-relaxed text-muted-foreground">
            {item.description}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function Steps({ items }: Readonly<{ items: Card[] }>) {
  return (
    <ol className="space-y-6">
      {items.map((item, i) => (
        <li key={item.title} className="flex gap-4">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-fluid-sm font-semibold text-foreground">
            {i + 1}
          </span>
          <div>
            <h3 className="font-semibold text-foreground">{item.title}</h3>
            <p className="mt-1 max-w-2xl text-fluid-sm leading-relaxed text-muted-foreground">
              {item.description}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function CompareTable({
  columns,
  rows,
}: Readonly<{
  columns: [string, string];
  rows: { label: string; values: [string, string] }[];
}>) {
  return (
    <table className="w-full table-fixed text-left text-fluid-sm">
      <thead>
        <tr className="border-b border-border text-foreground">
          <td className="w-1/4 py-3" />
          {columns.map((column) => (
            <th key={column} scope="col" className="py-3 pl-3 font-semibold">
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label} className="border-b border-border align-top">
            <th scope="row" className="py-3 font-medium text-foreground">
              {row.label}
            </th>
            {row.values.map((value, i) => (
              <td
                key={columns[i]}
                className="py-3 pl-3 leading-relaxed text-muted-foreground"
              >
                {value}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Quotes({ items }: Readonly<{ items: Quote[] }>) {
  if (items.length === 0) return null;
  return (
    <Section title="In their words">
      <ul className="grid gap-8 sm:grid-cols-2">
        {items.map((quote) => (
          <li key={quote.text}>
            <blockquote className="text-foreground">{quote.text}</blockquote>
            <p className="mt-2 text-fluid-sm text-muted-foreground">
              {quote.name}, {quote.role}
            </p>
          </li>
        ))}
      </ul>
    </Section>
  );
}
