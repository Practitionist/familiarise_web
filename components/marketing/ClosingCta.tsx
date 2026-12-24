import { HeroButtons } from "./Hero";
import type { Cta } from "./types";

export interface ClosingData {
  title: string;
  description: string;
  primaryCta: Cta;
  secondaryCta: Cta;
}

export function ClosingCta({ data }: Readonly<{ data: ClosingData }>) {
  return (
    <section className="bg-zinc-950 py-16 md:py-24">
      <div className="container mx-auto max-w-2xl px-4 md:px-6 text-center">
        <h2 className="mb-4 text-fluid-3xl font-bold tracking-tight text-white">
          {data.title}
        </h2>
        <p className="mb-8 leading-relaxed text-zinc-400">{data.description}</p>
        <HeroButtons primary={data.primaryCta} secondary={data.secondaryCta} />
      </div>
    </section>
  );
}
