import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { Button } from "@/components/ui/button";

import { ExpertSearch } from "./SearchHero";
import type { Cta } from "./types";

export function RecruitBand({
  title,
  description,
  cta,
}: Readonly<{ title: string; description: string; cta: Cta }>) {
  return (
    <section className="bg-lime-300 py-16 md:py-20 text-zinc-950">
      <div className="container mx-auto flex max-w-6xl flex-col items-start gap-6 px-4 md:flex-row md:items-center md:justify-between md:px-6">
        <div className="max-w-2xl">
          <h2 className="text-fluid-3xl md:text-fluid-4xl font-extrabold tracking-tight">
            {title}
          </h2>
          <p className="mt-3 text-fluid-lg">{description}</p>
        </div>
        <Button
          size="lg"
          className="h-12 shrink-0 bg-zinc-950 px-8 text-white hover:bg-zinc-800"
          asChild
        >
          <Link href={cta.href}>
            {cta.label}
            <ArrowRight className="ml-2 h-4 w-4" />
          </Link>
        </Button>
      </div>
    </section>
  );
}

export function SearchClosing({
  title,
  description,
  searchLabel,
  reassurance,
}: Readonly<{
  title: string;
  description: string;
  searchLabel: string;
  reassurance: string;
}>) {
  return (
    <section className="bg-indigo-950 py-20 md:py-32">
      <div className="container mx-auto flex max-w-3xl flex-col items-center px-4 text-center md:px-6">
        <h2 className="text-fluid-4xl md:text-fluid-5xl font-extrabold uppercase tracking-tight text-white">
          {title}
        </h2>
        <p className="mt-5 mb-8 text-fluid-lg text-indigo-100">{description}</p>
        <ExpertSearch label={searchLabel} />
        <p className="mt-5 text-fluid-sm text-indigo-200">{reassurance}</p>
      </div>
    </section>
  );
}
