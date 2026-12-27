import { TextLink } from "./CtaLink";
import { Section } from "./Section";
import type { Cta } from "./types";

/** Links from a goal page to the other ways of learning. */
export function MoreWays({
  title,
  items,
  flush,
}: Readonly<{
  title: string;
  items: { title: string; text: string; cta: Cta }[];
  flush?: boolean;
}>) {
  return (
    <Section title={title} flush={flush}>
      <div className="grid gap-5 md:grid-cols-3">
        {items.map((item) => (
          <div
            key={item.title}
            className="flex flex-col items-start rounded-[18px] border-2 border-page-line p-7"
          >
            <h3 className="text-2xl font-bold">{item.title}</h3>
            <p className="mb-5 mt-2">{item.text}</p>
            <TextLink cta={item.cta} className="mt-auto" />
          </div>
        ))}
      </div>
    </Section>
  );
}
