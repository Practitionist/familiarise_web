import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import {
  getCuratedExperts,
  getExpertsByTags,
} from "@/lib/data/explore-experts";
import { withBuildTimeRetry } from "@/lib/data/fail-open";

import { TextLink } from "./CtaLink";
import { Section } from "./Section";
import type { Cta } from "./types";

const SHOWN = 4;
const MINIMUM = 3;

/**
 * Real verified experts, or nothing: a thin row reads as an empty marketplace.
 * Experts with one of the page's tags come first; the best rated stand in when too few have one.
 */
export async function Experts({
  title,
  intro,
  tags,
  cta,
  flush,
}: Readonly<{
  title: string;
  intro: string;
  tags?: string[];
  cta: Cta;
  flush?: boolean;
}>) {
  const tagged = tags
    ? await withBuildTimeRetry(() => getExpertsByTags(tags, SHOWN))
    : [];
  const experts =
    tagged.length >= MINIMUM
      ? tagged
      : await withBuildTimeRetry(() => getCuratedExperts("rating", SHOWN));
  if (experts.length < MINIMUM) return null;
  return (
    <Section title={title} intro={intro} flush={flush}>
      <div className="-mx-5 flex snap-x gap-5 overflow-x-auto px-5 pb-2 lg:mx-0 lg:grid lg:grid-cols-4 lg:px-0">
        {experts.map((expert) => (
          <ExpertMiniCard
            key={expert.id}
            expert={expert}
            className="w-[78%] snap-center sm:w-[300px] lg:w-auto"
          />
        ))}
      </div>
      <TextLink cta={cta} className="mt-8 inline-block" />
    </Section>
  );
}
