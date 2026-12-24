"use client";

import { useEffect, useState } from "react";

import { cn } from "@/utils/tailwind";

export interface MenuItem {
  /** The id of the section it opens. */
  id: string;
  label: string;
}

/** How far past the anchor line still counts as having reached a section. */
const READING_LINE_SLACK_PX = 16;

/**
 * The page's sections: tabs that stay under the header, and a column on the left
 * from 1600px. The one being read carries `aria-current`.
 */
export function SectionMenu({
  items,
  label,
}: Readonly<{ items: readonly MenuItem[]; label: string }>) {
  const ids = items.map(({ id }) => id).join(",");
  const [active, setActive] = useState(items[0]?.id);

  useEffect(() => {
    const order = ids.split(",");
    const visible = new Set<string>();
    const firstReached = () => {
      const el = document.getElementById(order[0]);
      if (!el) return true;
      const line = Number.parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
      return el.getBoundingClientRect().top <= line + READING_LINE_SLACK_PX;
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        const next = firstReached()
          ? order.find((id) => visible.has(id))
          : order[0];
        if (next) setActive(next);
      },
      { rootMargin: "-25% 0px -60% 0px" },
    );
    for (const id of order) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [ids]);

  if (items.length < 2) return null;

  return (
    <nav
      aria-label={label}
      className="sticky top-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem))] z-20 -mx-4 border-b-[1.5px] border-page-line bg-white/95 px-4 md:-mx-8 md:px-8 xl:-mx-12 xl:px-12 [@media(min-width:1600px)]:static [@media(min-width:1600px)]:mx-0 [@media(min-width:1600px)]:border-0 [@media(min-width:1600px)]:p-0"
    >
      <ul className="flex gap-1 overflow-x-auto [scrollbar-width:none] md:gap-4 [@media(min-width:1600px)]:sticky [@media(min-width:1600px)]:top-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+1.5rem)] [@media(min-width:1600px)]:mt-10 [@media(min-width:1600px)]:flex-col [@media(min-width:1600px)]:gap-0 [@media(min-width:1600px)]:overflow-visible">
        {items.map((item) => (
          <li key={item.id} className="flex-none">
            <a
              href={`#${item.id}`}
              aria-current={active === item.id ? "true" : undefined}
              onClick={() => setActive(item.id)}
              className={cn(
                "flex min-h-14 items-center whitespace-nowrap border-b-4 px-2 text-base font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:-outline-offset-4 focus-visible:outline-page-deep [@media(min-width:1600px)]:min-h-[2.875rem] [@media(min-width:1600px)]:whitespace-normal [@media(min-width:1600px)]:border-b-0 [@media(min-width:1600px)]:border-l-[3px] [@media(min-width:1600px)]:pl-4",
                active === item.id
                  ? "border-page-deep text-page-deep"
                  : "border-transparent text-zinc-600 hover:text-zinc-950 [@media(min-width:1600px)]:border-page-line",
              )}
            >
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
