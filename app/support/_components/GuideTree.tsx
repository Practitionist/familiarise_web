import Link from "next/link";

import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

import { supportCategories } from "../_data/support-categories";
import { articlesForCategory, articleUrl } from "../_data/support-content";

/** The side menu of a topic or guide page: every topic, the current one open. */
export function GuideTree({
  topic,
  current,
}: Readonly<{ topic: string; current?: string }>) {
  return (
    <nav aria-label="All guides" className="hidden lg:block">
      <div className="sticky top-28 max-h-[calc(100vh-8rem)] overflow-y-auto pr-3">
        <ul>
          {supportCategories.map((category) => {
            const open = category.slug === topic;
            return (
              <li key={category.slug}>
                <Link
                  href={`/support/${category.slug}`}
                  aria-current={open && !current ? "page" : undefined}
                  className={cn(
                    "flex min-h-10 items-center py-1.5 leading-snug underline-offset-4 hover:underline",
                    open && "font-bold",
                    FOCUS,
                  )}
                >
                  {category.heading}
                </Link>
                {open && (
                  <ul className="mb-2 border-l-2 border-page-line pl-4">
                    {articlesForCategory(category.slug).map((article) => (
                      <li key={article.slug}>
                        <Link
                          href={articleUrl(article)}
                          aria-current={
                            article.slug === current ? "page" : undefined
                          }
                          className={cn(
                            "flex min-h-10 items-center py-1.5 text-[0.9375rem] leading-snug text-zinc-600 underline-offset-4 hover:underline aria-[current=page]:font-bold aria-[current=page]:text-page-deep",
                            FOCUS,
                          )}
                        >
                          {article.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </nav>
  );
}
