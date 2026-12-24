import { Check, Search } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";

import type { Cta } from "./types";

/** Submits to the expert directory, so it works before any script loads. */
export function ExpertSearch({ label }: Readonly<{ label: string }>) {
  return (
    <form
      action="/explore/experts"
      className="flex w-full max-w-xl gap-2 rounded-2xl bg-white p-2 shadow-xl"
    >
      <Search
        aria-hidden
        className="ml-2 h-5 w-5 shrink-0 self-center text-zinc-500"
      />
      <input
        name="search"
        aria-label={label}
        placeholder={label}
        className="min-w-0 flex-1 bg-transparent text-zinc-900 outline-none placeholder:text-zinc-500"
      />
      <Button
        type="submit"
        size="lg"
        className="bg-indigo-600 text-white hover:bg-indigo-500"
      >
        Search
      </Button>
    </form>
  );
}

export function SearchHero({
  eyebrow,
  titleLead,
  titleAccent,
  subtitle,
  searchLabel,
  popular,
  assurances,
  visual,
}: Readonly<{
  eyebrow: string;
  titleLead: string;
  titleAccent: string;
  subtitle: string;
  searchLabel: string;
  popular: Cta[];
  assurances: string[];
  visual: ReactNode;
}>) {
  return (
    <section className="relative overflow-hidden bg-indigo-950 pt-28 pb-16 md:pt-40 md:pb-28">
      <div className="absolute -top-32 right-0 h-[520px] w-[520px] rounded-full bg-fuchsia-600/30 blur-[120px]" />
      <div className="absolute bottom-0 -left-32 h-[420px] w-[420px] rounded-full bg-indigo-500/40 blur-[120px]" />
      <div className="container relative mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-4 md:px-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div>
          <p className="mb-4 text-fluid-sm font-semibold uppercase tracking-widest text-lime-300">
            {eyebrow}
          </p>
          <h1 className="mb-6 text-fluid-5xl md:text-fluid-6xl font-extrabold uppercase leading-[0.95] tracking-tight text-white">
            {titleLead} <span className="text-lime-300">{titleAccent}</span>
          </h1>
          <p className="mb-8 max-w-xl text-fluid-lg leading-relaxed text-indigo-100">
            {subtitle}
          </p>
          <ExpertSearch label={searchLabel} />
          <ul className="mt-5 flex flex-wrap gap-2">
            {popular.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="inline-block rounded-full border border-white/25 px-3 py-1.5 text-fluid-sm text-white hover:bg-white/10"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
          <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2">
            {assurances.map((line) => (
              <li
                key={line}
                className="flex items-center gap-2 text-fluid-sm text-indigo-100"
              >
                <Check className="h-4 w-4 shrink-0 text-lime-300" />
                {line}
              </li>
            ))}
          </ul>
        </div>
        {visual}
      </div>
    </section>
  );
}
