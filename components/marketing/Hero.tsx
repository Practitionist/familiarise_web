import { ArrowRight, Check } from "lucide-react";
import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import type { Cta } from "./types";

export interface HeroData {
  eyebrow: string;
  titleLead: string;
  titleAccent: string;
  subtitle: string;
  primaryCta: Cta;
  secondaryCta: Cta;
  assurances: string[];
  /** What is not open yet, said next to the headline it qualifies. */
  status?: string;
}

export function HeroButtons({
  primary,
  secondary,
}: Readonly<{ primary: Cta; secondary: Cta }>) {
  return (
    <div className="flex flex-col sm:flex-row justify-center gap-3">
      <Button
        size="lg"
        className="bg-white text-zinc-900 hover:bg-zinc-200 px-8 h-12 text-base"
        asChild
      >
        <Link href={primary.href}>
          {primary.label}
          <ArrowRight className="w-4 h-4 ml-2" />
        </Link>
      </Button>
      <Button
        variant="outline"
        size="lg"
        className="bg-transparent border-zinc-700 text-white hover:bg-zinc-800 hover:text-white px-8 h-12 text-base"
        asChild
      >
        <Link href={secondary.href}>{secondary.label}</Link>
      </Button>
    </div>
  );
}

export function Hero({ data }: Readonly<{ data: HeroData }>) {
  return (
    <section className="relative overflow-hidden bg-zinc-950 pt-32 pb-16 md:pt-40 md:pb-24">
      <div className="absolute inset-0 grid-pattern opacity-20" />
      <div className="container relative mx-auto max-w-3xl px-4 md:px-6 text-center">
        <p className="mb-4 text-fluid-xs font-medium uppercase tracking-[0.2em] text-zinc-500">
          {data.eyebrow}
        </p>
        <h1 className="mb-5 text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight text-white">
          {data.titleLead}{" "}
          <span className="silver-text">{data.titleAccent}</span>
        </h1>
        <p className="mx-auto mb-6 max-w-xl text-fluid-lg leading-relaxed text-zinc-400">
          {data.subtitle}
        </p>
        {data.status && (
          <Badge
            variant="outline"
            className="mb-6 border-zinc-700 bg-zinc-900 text-zinc-200"
          >
            {data.status}
          </Badge>
        )}
        <HeroButtons primary={data.primaryCta} secondary={data.secondaryCta} />
        <ul className="mt-8 flex flex-wrap justify-center gap-x-6 gap-y-2">
          {data.assurances.map((line) => (
            <li
              key={line}
              className="flex items-center gap-2 text-fluid-sm text-zinc-400"
            >
              <Check className="w-4 h-4 shrink-0 text-zinc-500" />
              {line}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
