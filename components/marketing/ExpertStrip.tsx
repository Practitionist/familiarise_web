import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import { getCuratedExperts } from "@/lib/data/explore-experts";
import { withBuildTimeRetry } from "@/lib/data/fail-open";

import { Section } from "./Section";

const MINIMUM_EXPERTS = 3;

/** Real verified experts, or nothing: a thin row reads as an empty marketplace. */
export async function ExpertStrip() {
  const experts = await withBuildTimeRetry(() =>
    getCuratedExperts("rating", 6),
  );
  if (experts.length < MINIMUM_EXPERTS) return null;
  return (
    <Section title="Experts you can book" muted>
      <div className="flex gap-4 overflow-x-auto pb-4">
        {experts.map((expert) => (
          <ExpertMiniCard key={expert.id} expert={expert} />
        ))}
      </div>
    </Section>
  );
}
