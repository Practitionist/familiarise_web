import Link from "next/link";

import { SHELF, WRAP } from "@/components/marketing/Section";
import { rowLayout } from "@/lib/explore/shelves";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

import { ExpertCard } from "./ExpertCard";
import { Marquee } from "./Marquee";
import { FOCUS_LIGHT, SectionHead, SILVER, TEXT_LINK } from "./ui";

const TOP = "pt-[clamp(4.5rem,8vw,9rem)]";

export function FeaturedExpertsSection({
  experts,
}: Readonly<{ experts: IExpertCardData[] }>) {
  const layout = rowLayout(experts.length);
  if (layout === "none") return null;

  const title = (
    <>
      Meet some of the people <span className={SILVER}>you could ask</span>
    </>
  );
  const link = (
    <>
      <span>Highest rated first.</span>
      <Link
        href="/explore/experts"
        className={cn(TEXT_LINK, FOCUS_LIGHT, "text-white")}
      >
        View all experts
      </Link>
    </>
  );

  return (
    <section aria-labelledby="meet-experts" className={TOP}>
      {layout === "moving" ? (
        <Marquee
          id="meet-experts"
          label="experts"
          title={title}
          aside={link}
          rows={[
            {
              key: "experts",
              seconds: 75,
              items: experts.map((expert) => (
                <ExpertCard
                  key={expert.id}
                  expert={expert}
                  className="mx-2.5 w-[272px] flex-none md:w-[clamp(272px,18vw,440px)]"
                />
              )),
            },
          ]}
        />
      ) : (
        <>
          <SectionHead id="meet-experts" dark title={title}>
            <div className="flex flex-wrap items-center gap-x-[18px]">
              {link}
            </div>
          </SectionHead>
          <div className={WRAP}>
            <div className={SHELF}>
              {experts.map((expert) => (
                <ExpertCard
                  key={expert.id}
                  expert={expert}
                  className="snap-center"
                />
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
