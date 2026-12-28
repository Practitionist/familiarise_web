"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";

import { FOCUS, TEXT_LINK } from "@/components/explore/details/styles";
import { H3, LIST_LINK, RULE } from "@/components/marketing/Reading";
import { SUBHEADING, WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { supportCategories } from "../_data/support-categories";
import {
  articlesForCategory,
  articleUrl,
  searchSupport,
} from "../_data/support-content";
import { HelpSearchField } from "./HelpSearchField";

/** Every guide on one page, grouped by topic, narrowed by what is typed. */
export function HelpFrontView({
  value,
  onChange,
}: Readonly<{ value: string; onChange?: (next: string) => void }>) {
  const query = value.trim();
  const results = useMemo(() => searchSupport(query), [query]);
  const found = new Set(results.map(articleUrl));
  const count = `${results.length} ${results.length === 1 ? "guide" : "guides"}`;
  let status = "Every guide is on this page. Type to narrow the list.";
  if (query) {
    status =
      results.length === 0
        ? `Nothing matches “${query}”`
        : `${count} about “${query}”`;
  }

  return (
    <section
      className={cn(
        WRAP,
        "grid gap-x-14 pb-16 pt-8 md:pt-12 lg:grid-cols-[16rem_minmax(0,1fr)]",
      )}
    >
      {query ? (
        <div className="hidden lg:block" />
      ) : (
        <nav aria-label="Topics" className="hidden lg:block">
          <div className="sticky top-28">
            <p className="font-bold">Topics</p>
            <ul className="mt-2">
              {supportCategories.map((category) => (
                <li key={category.slug}>
                  <Link
                    href={`/support/${category.slug}`}
                    className={cn(
                      "flex min-h-10 items-center py-1.5 leading-snug underline-offset-4 hover:underline",
                      FOCUS,
                    )}
                  >
                    {category.heading}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </nav>
      )}
      <div className="min-w-0">
        <h1 className={SUBHEADING}>Help centre</h1>
        <p role="status" className="mt-2 text-zinc-600">
          {status}
        </p>
        <HelpSearchField
          className="mt-6"
          value={value}
          onChange={(event) => onChange?.(event.target.value)}
          onClear={value ? () => onChange?.("") : undefined}
        />
        {query && results.length === 0 ? (
          <div className="mt-8 min-h-[14rem]">
            <p className="max-w-[38em] text-lg">
              Try one or two plain words, such as “refund” or “camera”. Or ask
              us below.
            </p>
            <p className="mt-3">
              <button
                type="button"
                onClick={() => onChange?.("")}
                className={TEXT_LINK}
              >
                See every topic
              </button>
            </p>
          </div>
        ) : (
          <div className="mt-8">
            {supportCategories.map((category) => {
              const articles = articlesForCategory(category.slug).filter(
                (article) => !query || found.has(articleUrl(article)),
              );
              if (articles.length === 0) return null;
              return (
                <section key={category.slug} className={cn(RULE, "py-6")}>
                  <h2 className={H3}>{category.heading}</h2>
                  <ul className="mt-2 grid gap-x-10 md:grid-cols-2">
                    {articles.map((article) => (
                      <li key={article.slug}>
                        <Link
                          href={articleUrl(article)}
                          className={cn(
                            "inline-flex min-h-11 items-center py-1.5",
                            LIST_LINK,
                          )}
                        >
                          {article.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

/** The search is kept in `?q=`, so a list of results can be shared. */
export function HelpFront() {
  const pathname = usePathname();
  const params = useSearchParams();
  const [value, setValue] = useState(() => params.get("q") ?? "");

  function change(next: string) {
    setValue(next);
    // History API, not router.replace: results are client state, so a
    // navigation per keystroke would refetch the page for nothing.
    const search = new URLSearchParams(params.toString());
    if (next.trim()) search.set("q", next.trim());
    else search.delete("q");
    const query = search.toString();
    window.history.replaceState(
      null,
      "",
      query ? `${pathname}?${query}` : pathname,
    );
  }

  return <HelpFrontView value={value} onChange={change} />;
}
