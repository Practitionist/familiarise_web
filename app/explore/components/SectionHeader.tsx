"use client";

import Link from "next/link";

interface SectionHeaderProps {
  title: string;
  seeAllHref?: string;
  onSeeAllClick?: () => void;
  icon?: React.ReactNode;
}

const SEE_ALL =
  "inline-flex min-h-11 items-center text-[0.9375rem] font-bold underline underline-offset-[5px] hover:opacity-75 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";

export default function SectionHeader({
  title,
  seeAllHref,
  onSeeAllClick,
}: Readonly<SectionHeaderProps>) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
      <h2 className="text-balance font-headline text-[clamp(1.875rem,3vw,2.875rem)] font-extrabold leading-none tracking-[-0.045em]">
        {title}
      </h2>
      {onSeeAllClick ? (
        <button type="button" onClick={onSeeAllClick} className={SEE_ALL}>
          See all
        </button>
      ) : (
        seeAllHref && (
          <Link href={seeAllHref} className={SEE_ALL}>
            See all
          </Link>
        )
      )}
    </div>
  );
}
