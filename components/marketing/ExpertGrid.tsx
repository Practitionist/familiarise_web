import Link from "next/link";

import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import { Button } from "@/components/ui/button";
import { getCuratedExperts } from "@/lib/data/explore-experts";
import { withBuildTimeRetry } from "@/lib/data/fail-open";

import { Section } from "./Section";

const MINIMUM_EXPERTS = 3;

/** Real verified experts, or nothing: a thin row reads as an empty marketplace. */
export async function ExpertGrid({
  title,
  intro,
}: Readonly<{ title: string; intro: string }>) {
  const experts = await withBuildTimeRetry(() =>
    getCuratedExperts("rating", 8),
  );
  if (experts.length < MINIMUM_EXPERTS) return null;
  return (
    <Section title={title} intro={intro}>
      <div className="flex gap-4 overflow-x-auto pb-4 md:grid md:grid-cols-[repeat(auto-fill,minmax(260px,1fr))] md:overflow-visible">
        {experts.map((expert) => (
          <ExpertMiniCard key={expert.id} expert={expert} />
        ))}
      </div>
      <Button asChild size="lg" variant="outline" className="mt-8">
        <Link href="/explore/experts">See all experts</Link>
      </Button>
    </Section>
  );
}
