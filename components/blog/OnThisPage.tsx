"use client";

import { useEffect, useState } from "react";

import type { Heading } from "@/lib/blog/headings";

export function OnThisPage({
  headings,
}: Readonly<{ headings: readonly Heading[] }>) {
  const [active, setActive] = useState<string>();

  useEffect(() => {
    const elements = headings.flatMap(
      ({ id }) => document.getElementById(id) ?? [],
    );
    // "Intersecting" means above the line 30% down the screen; the last such heading is being read.
    const passed = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) passed.add(entry.target);
          else passed.delete(entry.target);
        }
        setActive(elements.findLast((element) => passed.has(element))?.id);
      },
      { rootMargin: "1000000px 0px -70% 0px" },
    );
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [headings]);

  return (
    <nav aria-label="On this page">
      <ul className="mt-1">
        {headings.map(({ id, text, level }) => (
          <li key={id} className={level === 3 ? "pl-4" : undefined}>
            <a
              href={`#${id}`}
              aria-current={id === active ? "location" : undefined}
              className="flex min-h-10 items-center py-1.5 leading-snug text-zinc-600 underline-offset-4 hover:text-zinc-950 hover:underline aria-[current=location]:font-bold aria-[current=location]:text-zinc-950 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep"
            >
              {text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
