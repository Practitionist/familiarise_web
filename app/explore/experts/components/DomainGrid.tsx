"use client";

import { memo, useState } from "react";
import Image from "next/image";

import { fieldDetail } from "@/components/home/fields";
import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { FOCUS, TEXT_BUTTON } from "./theme";

interface DomainWithCount {
  id: string;
  name: string;
  expertCount: number;
}

interface DomainGridProps {
  domains: DomainWithCount[];
  onDomainSelect: (domainId: string) => void;
}

const INITIAL_DISPLAY = 9;

/** The field tiles under `#domains`; fields with a photo get the bigger ones. */
function DomainGridImpl({
  domains,
  onDomainSelect,
}: Readonly<DomainGridProps>) {
  const [expanded, setExpanded] = useState(false);

  // Only fields with verified experts, most experts first.
  const listed = domains
    .filter((domain) => domain.expertCount > 0)
    .sort((x, y) => y.expertCount - x.expertCount);
  if (listed.length === 0) return null;

  const displayed = expanded ? listed : listed.slice(0, INITIAL_DISPLAY);

  return (
    <section
      id="domains"
      aria-labelledby="browse-by-field"
      className={cn(
        WRAP,
        "scroll-mt-[calc(var(--header-height,5rem)+1rem)] py-9 md:py-12",
      )}
    >
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2
          id="browse-by-field"
          className="font-headline text-[clamp(1.875rem,3vw,2.875rem)] font-extrabold leading-none tracking-[-0.045em]"
        >
          Browse by field
        </h2>
        {listed.length > INITIAL_DISPLAY && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((was) => !was)}
            className={TEXT_BUTTON}
          >
            {expanded
              ? "Show fewer fields"
              : `View all ${listed.length} fields`}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-3">
        {displayed.map((domain, index) => {
          const photo = fieldDetail(domain.name)?.photo;
          return (
            <button
              key={domain.id}
              type="button"
              onClick={() => onDomainSelect(domain.id)}
              className={cn(
                "group relative isolate flex grow basis-[calc(50%-0.375rem)] items-end overflow-hidden rounded-[20px] bg-black p-4 text-left text-white",
                photo
                  ? "min-h-32 md:min-h-[clamp(13.75rem,16vw,21rem)] md:basis-[30%] [@media(min-width:1700px)]:basis-[18%]"
                  : "min-h-32 md:min-h-[clamp(6rem,8vw,10.5rem)] md:basis-[22%] [@media(min-width:1700px)]:basis-[14%]",
                photo && index === 0 && "min-h-44 basis-full",
                photo && index < 2 && "md:basis-[45%]",
                FOCUS,
              )}
            >
              {photo && (
                <Image
                  src={photo.src}
                  alt=""
                  fill
                  sizes="(min-width: 768px) 45vw, 100vw"
                  className="-z-20 object-cover transition-transform duration-500 group-hover:scale-105 motion-reduce:transition-none"
                />
              )}
              <span
                aria-hidden="true"
                className="absolute inset-0 -z-10 bg-gradient-to-t from-black/90 via-black/40 to-transparent"
              />
              <span className="font-headline text-[clamp(1.3rem,1.8vw,2.5rem)] font-extrabold leading-tight tracking-[-0.03em]">
                {domain.name}
                <span className="block font-sans text-sm font-semibold tracking-normal">
                  {domain.expertCount}{" "}
                  {domain.expertCount === 1 ? "expert" : "experts"}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

const DomainGrid = memo(DomainGridImpl);
export default DomainGrid;
