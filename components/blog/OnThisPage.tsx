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
      <ul className="space-y-1.5 text-sm">
        {headings.map(({ id, text, level }) => (
          <li key={id} className={level === 3 ? "pl-4" : undefined}>
            <a
              href={`#${id}`}
              aria-current={id === active ? "location" : undefined}
              className="block text-muted-foreground hover:text-foreground aria-[current=location]:font-medium aria-[current=location]:text-foreground"
            >
              {text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
