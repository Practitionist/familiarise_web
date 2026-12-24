import { Search } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";

/** Submits to the expert directory, so it works before any script loads. */
export function ExpertSearch({ label }: Readonly<{ label: string }>) {
  return (
    <form
      action="/explore/experts"
      className="flex w-full max-w-xl gap-2 rounded-lg bg-white p-2"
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
        className="bg-coral font-bold text-zinc-950 hover:bg-coral/90"
      >
        Search
      </Button>
    </form>
  );
}

export function SearchHero({
  eyebrow,
  title,
  subtitle,
  searchLabel,
  note,
  visual,
}: Readonly<{
  eyebrow: string;
  title: string;
  subtitle: string;
  searchLabel: string;
  note: string;
  visual: ReactNode;
}>) {
  return (
    <section className="bg-zinc-950 pt-28 pb-16 md:pt-40 md:pb-24">
      <div className="container mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-4 md:px-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div>
          <p className="mb-4 font-bold text-coral">{eyebrow}</p>
          <h1 className="mb-6 text-fluid-4xl md:text-fluid-5xl font-extrabold tracking-tight text-white">
            {title}
          </h1>
          <p className="mb-8 max-w-xl text-fluid-lg leading-relaxed text-zinc-300">
            {subtitle}
          </p>
          <ExpertSearch label={searchLabel} />
          <p className="mt-6 max-w-xl text-zinc-400">{note}</p>
        </div>
        {visual}
      </div>
    </section>
  );
}
