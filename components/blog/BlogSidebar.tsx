import Link from "next/link";

import { FOCUS } from "@/components/explore/details/styles";
import { categoryTree } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";
import { cn } from "@/utils/tailwind";

/** Every article by subject; wide screens only, a phone reads the list page. */
export function BlogSidebar({
  articles,
  current,
}: Readonly<{ articles: readonly Article[]; current?: string }>) {
  return (
    <nav aria-label="All articles" className="hidden lg:block">
      <div className="sticky top-28 max-h-[calc(100vh-8rem)] overflow-y-auto pr-3">
        {categoryTree(articles).map((category) => (
          <div key={category.id} className="mb-5">
            <p className="font-bold">{category.title}</p>
            <ul className="mt-1 border-l-2 border-page-line pl-4">
              {category.subcategories
                .flatMap((subcategory) => subcategory.articles)
                .map((article) => (
                  <li key={article.slug}>
                    <Link
                      href={`/blog/${article.slug}`}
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
          </div>
        ))}
      </div>
    </nav>
  );
}
