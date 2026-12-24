import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { SectionMenu, type MenuItem } from "./SectionMenu";

/**
 * The page under its opening: the section menu, the content and the panel.
 * The panel has its own column from `lg`; on a phone it sits between `before` and `children`.
 */
export function DetailsFrame({
  menu,
  menuLabel,
  before,
  panel,
  children,
}: Readonly<{
  /** Only the sections the page shows. */
  menu: readonly MenuItem[];
  menuLabel: string;
  before?: ReactNode;
  panel: ReactNode;
  children?: ReactNode;
}>) {
  return (
    <div
      className={cn(
        WRAP,
        "[@media(min-width:1600px)]:grid [@media(min-width:1600px)]:grid-cols-[12.5rem_minmax(0,1fr)] [@media(min-width:1600px)]:gap-x-[clamp(2.25rem,2.6vw,4rem)]",
      )}
    >
      <SectionMenu items={menu} label={menuLabel} />
      <div className="flex min-w-0 flex-col pb-14 [@media(min-width:1600px)]:col-start-2 md:pb-[clamp(3.5rem,6vw,6.25rem)] lg:grid lg:grid-cols-[minmax(0,1fr)_25rem] lg:grid-rows-[auto_1fr] lg:gap-x-[clamp(2.25rem,2.8vw,4rem)] [@media(min-width:2400px)]:grid-cols-[minmax(0,1fr)_27.5rem]">
        {before && (
          <div className="min-w-0 lg:col-start-1 lg:row-start-1">{before}</div>
        )}
        <div className="min-w-0 pt-8 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:pt-10">
          {panel}
        </div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-2">{children}</div>
      </div>
    </div>
  );
}

/** The tinted card that carries the price and the one action. It pins beside the content from `lg`. */
export function DetailsPanel({
  id,
  label,
  className,
  children,
}: Readonly<{
  id?: string;
  label: string;
  className?: string;
  children: ReactNode;
}>) {
  return (
    <aside
      id={id}
      aria-label={label}
      className={cn(
        "scroll-mt-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+4.5rem)] rounded-[26px] bg-page-soft p-6 text-[0.9375rem] leading-normal lg:sticky lg:top-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+4.5rem)] lg:max-h-[calc(100vh-var(--maintenance-banner-height,0px)-var(--header-height,5rem)-5.5rem)] lg:overflow-y-auto lg:overscroll-contain lg:[scrollbar-width:none] [&::-webkit-scrollbar]:hidden [@media(min-width:1600px)]:top-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+1rem)] [@media(min-width:1600px)]:max-h-[calc(100vh-var(--maintenance-banner-height,0px)-var(--header-height,5rem)-2rem)]",
        className,
      )}
    >
      {children}
    </aside>
  );
}
